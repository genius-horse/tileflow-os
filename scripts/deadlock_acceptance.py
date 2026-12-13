"""Exercise the shared deadlock monitor on an isolated Linux service."""
import argparse
import json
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
        for number, scenario in enumerate(('pair', 'triple', 'wait'), 1):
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
                    if frame['event'] == 'detected' and not live:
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
            if scenario == 'wait':
                assert 'waiting' in events and not any(f['cycle'] or f['victim'] for f in frames)
                assert 'rollback' not in events and 'retry' not in events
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
