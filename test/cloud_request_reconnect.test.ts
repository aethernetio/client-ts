import { BMap } from '../src/aether_rcollection';

test('a disconnected lookup can be requeued once without repeating resolved requests', () => {
    const requests = new BMap<string, boolean>('clouds', 5000, 10);
    const pending = requests.getFuture('verifier');
    requests.getFuture('resolved');
    requests.getFuture('other');
    expect(requests.pollAllRequests()).toEqual(['verifier', 'resolved', 'other']);
    requests.put('resolved', true);
    requests.getFuture('waiting');
    const retry = (key: string) => key !== 'other';
    requests.requeuePendingRequests(retry);
    requests.requeuePendingRequests(retry);
    expect(requests.pollAllRequests()).toEqual(['waiting', 'verifier']);
    requests.put('verifier', true);
    expect(pending.getNow()).toBe(true);
});
