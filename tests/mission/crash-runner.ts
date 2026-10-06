// Spawned by store.test.ts: starts a route mission on a file log, takes the
// first branch, prints READY and waits to be killed with SIGKILL.
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../src/mission/route/events';
import { RouteMissionService } from '../../src/mission/route/service';
import { FileEventStore } from '../../src/mission/store';
import { loadHollow, MINE, request, season } from './fixtures';

const [dir, t0, hollow] = process.argv.slice(2) as [string, string, string];
const world = loadHollow(hollow);
const svc = new RouteMissionService({ store: new FileEventStore<RouteEventT, NewRouteEvent>(dir, RouteEvent), world, season, now: () => Number(t0), secret: 'test-secret' });

const s = svc.commission(request(MINE));
const go = s.checkpoint!.branches.find((b) => b.kind === 'continue')!;
svc.decide(MINE, go.branch_id, { kind: 'player_approval', approval_id: 'apr_9z8y7x6w' });
process.stdout.write('READY\n');
setInterval(() => {}, 1_000);
