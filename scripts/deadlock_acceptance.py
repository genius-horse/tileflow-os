"""Exercise the shared deadlock monitor on an isolated Linux service."""
import argparse
import json
from itertools import permutations
from pathlib import Path
import tempfile
import time

from acceptance import Client, ROOT, png, finish
from recovery_acceptance import instance


def start(client, scenario, status=200):
    response = client.call('/api/deadlock', method='POST', status=status,
                           headers={'Content-Type': 'application/json'},
                           body=json.dumps({'scenario': scenario}).encode())
    if status == 200:
        return json.loads(response)


def check_banker(frames):
    # Independent oracle: exhaust every possible completion order.
    claims = {1: {1, 2}, 2: {2, 3}, 3: {3, 1}}
    def orders(held, active):
        for order in permutations(active):
            work = {1, 2, 3}.difference(*held.values())
            for worker in order:
                if not (claims[worker] - held[worker]) <= work:
                    break
                work.update(held[worker])
            else:
                yield list(order)

    previous = {id_: set() for id_ in claims}
    blocked = []
    completed = []
    for f in frames:
        assert not f['cycle'] and not f['victim']
        active = {t['id'] for t in f['tasks'] if t['status'] != 'done'}
        held = {t['id']: set(t['held']) for t in f['tasks']}
        assert set(f['available']) == {1, 2, 3}.difference(*held.values())
        assert f['sequence'] in list(orders(held, active))
        for t in f['tasks']:
            i = t['id']
            assert set(t['maximum']) == claims[i]
            assert set(t['need']) == (claims[i] - held[i] if i in active else set())
        actor = f['actor']
        if f['event'] in ('released', 'finished'):
            assert previous[actor] == claims[actor]
            assert held == {**previous, actor: set()}
            completed.append(actor)
        else:
            trial = f['trial']
            r = trial['resource']
            assert r in claims[actor] and not any(r in assets for assets in previous.values())
            tentative = {**previous, actor: previous[actor] | {r}}
            choices = list(orders(tentative, active))
            assert trial['safe'] == bool(choices)
            assert set(trial['available']) == {1, 2, 3}.difference(*tentative.values())
            if choices:
                assert f['event'] == 'granted' and trial['sequence'] in choices
                assert held == tentative
            else:
                assert f['event'] == 'deferred' and not trial['sequence']
                assert held == previous and f['tasks'][actor-1]['want'] == r
                blocked.append((actor, r, f['sequence']))
        previous = held
    assert blocked == [(3, 3, [2, 1, 3])]
    assert completed == [2, 1, 3]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', type=Path, default=ROOT / 'build/tileflow')
    binary = parser.parse_args().binary.resolve()
    with tempfile.TemporaryDirectory() as tmp, instance(binary, ROOT / 'web', Path(tmp) / 'lab.img') as (proc, admin, port):
        observer, alice = Client(port), Client(port)
        observer.login('admin')
        alice.login('alice')
        Client(port).call('/api/deadlock', status=401)
        alice.call('/api/deadlock', status=403)
        start(alice, 'pair', 403)
        start(admin, 'invalid', 400)
        for number, scenario in enumerate(('pair', 'triple', 'banker'), 1):
            run = start(admin, scenario)
            assert run['running'] and run['run'] == number
            start(observer, 'pair', 409)
            limit = time.monotonic() + 22
            live = False
            while True:
                state = json.loads(observer.call('/api/deadlock'))
                assert state['run'] == number and state['scenario'] == scenario
                if not state['running']:
                    break
                if state['frames']:
                    frame = state['frames'][-1]
                    if frame['event'] in ('detected', 'deferred') and not live:
                        tids = {t['tid'] for t in frame['tasks']}
                        assert len(tids) == len(frame['tasks'])
                        assert all(Path(f'/proc/{proc.pid}/task/{tid}').exists() for tid in tids)
                        live = True
                        if scenario == 'pair':
                            job = alice.submit('concurrent.png', png(180, 120, 4), 'grayscale', 'normal')
                            finish(admin, [job])
                assert time.monotonic() < limit, 'monitor stalled'
                time.sleep(.15)
            frames = state['frames']
            events = [f['event'] for f in frames]
            assert events[-1] == 'finished'
            assert all(t['status'] == 'done' and not t['held'] and not t['want'] for t in frames[-1]['tasks'])
            assert frames == json.loads(admin.call('/api/deadlock'))['frames']
            for f in frames:
                owners = {r: t['id'] for t in f['tasks'] for r in t['held']}
                assert len(owners) == sum(len(t['held']) for t in f['tasks'])
                assert all(t['wait_for'] == owners.get(t['want'], 0) for t in f['tasks'])
            if scenario == 'banker':
                assert live
                check_banker(frames)
            else:
                assert live and events.count('detected') == events.count('rollback') == events.count('retry') == 1
                assert events.index('detected') < events.index('rollback') < events.index('retry')
                hit = frames[events.index('detected')]
                expected = [1, 2] if scenario == 'pair' else [1, 2, 3]
                assert hit['cycle'] == expected and hit['victim'] == max(expected)
                rolled = frames[events.index('rollback')]
                assert not rolled['cycle'] and not rolled['tasks'][-1]['held']
                assert frames[events.index('retry')]['actor'] == hit['victim']
            print('PASS', scenario, events, flush=True)
        start(admin, 'pair')  # also verify prompt shutdown while workers are waiting


if __name__ == '__main__':
    main()
