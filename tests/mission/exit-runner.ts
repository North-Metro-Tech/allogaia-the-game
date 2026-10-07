// Spawned by store.test.ts: commissions a route mission on a file log, which takes the
// directory's writer lock, says whether the lock is there, then exits normally.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../src/mission/route/events';
import { RouteMissionService } from '../../src/mission/route/service';
import { FileEventStore } from '../../src/mission/store';
import { loadHollow, MINE, request, season } from './fixtures';

const [dir, t0, hollow] = process.argv.slice(2) as [string, string, string];
const world = loadHollow(hollow);
const svc = new RouteMissionService({ store: new FileEventStore<RouteEventT, NewRouteEvent>(dir, RouteEvent), world, season, now: () => Number(t0), secret: 'test-secret' });

svc.commission(request(MINE));
process.stdout.write(existsSync(join(dir, '.writer.lock')) ? 'LOCKED\n' : 'UNLOCKED\n');
