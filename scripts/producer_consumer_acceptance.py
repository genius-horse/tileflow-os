"""Check bounded FIFO events from two independent admin clients on a private image."""
import argparse
import json
from pathlib import Path
import tempfile
import time

from acceptance import Client, ROOT, png, finish
from recovery_acceptance import instance

API = '/api/producer-consumer'


def start(client, scenario, status=200):
    return json.loads(client.call(API, method='POST', status=status,
                                  headers={'Content-Type': 'application/json'},
                                  body=json.dumps({'scenario': scenario}).encode()))


def verify(run):
    capacity, total = run['capacity'], run['total']
    slots = [0] * capacity
    puts, takes, waiting = [], [], set()
    counts = {w['name']: 0 for w in run['frames'][0]['workers']}
    assert len(counts) == (4 if run['scenario'] == 'multi' else 2)
    events = []
    for f in run['frames']:
        event, name = f['event'], f['actor']
        events.append(event)
        size = len(puts) - len(takes)
        if event == 'put':
            assert name.startswith('P') and name not in waiting and size < capacity
            slot = len(puts) % capacity
            assert not slots[slot] and f['slot'] == slot
            slots[slot] = f['item']
            puts.append(f['item'])
            counts[name] += 1
        elif event == 'take':
            assert name.startswith('C') and name not in waiting and size > 0
            slot = len(takes) % capacity
            assert f['slot'] == slot and slots[slot] == f['item'] == puts[len(takes)]
            slots[slot] = 0
            takes.append(f['item'])
            counts[name] += 1
        elif event in ('full', 'empty'):
            assert name not in waiting
            assert size == (capacity if event == 'full' else 0)
            assert name.startswith('P' if event == 'full' else 'C')
            waiting.add(name)
        elif event == 'wake':
            assert name in waiting and name[0] != f['peer'][0]
            assert (size < capacity if name.startswith('P') else size > 0)
            waiting.remove(name)
        else:
            assert event == 'start'
        assert f['slots'] == slots
        assert (f['read'], f['write']) == (len(takes) % capacity, len(puts) % capacity)
        assert (f['produced'], f['consumed']) == (len(puts), len(takes))
        assert {w['name'] for w in f['workers'] if w['status'] == 'waiting'} == waiting
        assert {w['name']: w['count'] for w in f['workers']} == counts
    assert not waiting and not any(slots)
    assert puts == takes == list(range(1, total + 1))
    assert all(w['status'] == 'done' for w in run['frames'][-1]['workers'])
    assert all(n == total * 2 // len(counts) for n in counts.values())
    if run['scenario'] != 'multi':
        assert run['scenario'] in events and 'wake' in events
    print('PASS', run['scenario'], counts, events.count('wake'), 'wake-ups', flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', type=Path, default=ROOT / 'build/tileflow')
    binary = parser.parse_args().binary.resolve()
    with tempfile.TemporaryDirectory() as tmp, instance(binary, ROOT / 'web', Path(tmp) / 'pc.img') as (proc, admin, port):
        observer, alice = Client(port), Client(port)
        observer.login('admin')
        alice.login('alice')
        Client(port).call(API, status=401)
        alice.call(API, status=403)
        start(alice, 'full', 403)
        start(admin, 'invalid', 400)
        for i, scenario in enumerate(('full', 'empty', 'multi'), 1):
            run = start(admin, scenario)
            assert run['running'] and run['run'] == i
            start(observer, 'empty', 409)
            limit, live = time.monotonic() + 25, False
            while True:
                state = json.loads(observer.call(API))
                assert state['scenario'] == scenario and state['run'] == i
                if not state['running']:
                    break
                if not live and state['frames']:
                    tids = [w['tid'] for w in state['frames'][-1]['workers']]
                    assert len(tids) == len(set(tids))
                    assert all(Path(f'/proc/{proc.pid}/task/{tid}').exists() for tid in tids)
                    live = True
                    if scenario == 'full':
                        job = alice.submit('independent.png', png(180, 120, 4), 'grayscale', 'normal')
                        finish(admin, [job])
                assert time.monotonic() < limit
                time.sleep(.2)
            assert live and state == json.loads(admin.call(API))
            verify(state)
        start(admin, 'empty')
        time.sleep(.65)  # shutdown while a consumer is blocked


if __name__ == '__main__':
    main()
