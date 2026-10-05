// Spawned by store.test.ts: starts a mission on a file log, makes one
// decision, prints READY and waits to be killed with SIGKILL.
import { MissionService } from '../../src/mission/service';
import { FileEventStore } from '../../src/mission/store';

const [dir, t0] = process.argv.slice(2) as [string, string];
const H = 60 * 60 * 1000;
const clock = { t: Number(t0) };
const svc = new MissionService({ store: new FileEventStore(dir), now: () => clock.t, secret: 'test-secret' });

svc.commission({ mission_id: 'msn_crashtest01', season_id: 'ssn_s01hollow', stake: 50 });
clock.t += 3 * H;
svc.tick();
svc.decide('msn_crashtest01', { point: 'approach', option: 'balanced', authority: { kind: 'player_approval', approval_id: 'apr_9z8y7x6w' } });
process.stdout.write('READY\n');
setInterval(() => {}, 1_000);
