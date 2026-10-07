import Phaser from 'phaser';
import { AgentLoop, type StepRecord } from '../agent/loop';
import type { Brain } from '../brain/brain';
import { CapabilityApi } from '../capability/api';
import type { TerminalState, WaypointId, WorldEvent } from '../world/types';
import { World } from '../world/world';

const TICK_MS = 900;
const FLOOR_Y = 340;
const WAYPOINT_X: Record<WaypointId, number> = { bay: 180, corridor: 480, terminal: 760 };

const COLOURS = {
  floor: 0x1b2430,
  marker: 0x3a4a5c,
  agent: 0x5ec8ff,
  terminalBody: 0x2a3340,
  screen: { idle: 0x334455, inspected: 0xe0b341, 'mission-listed': 0x4fd18b } satisfies Record<TerminalState, number>,
};

/** Pure presentation. Reads world events; never decides anything. */
export class HqScene extends Phaser.Scene {
  private world!: World;
  private api!: CapabilityApi;
  private loop!: AgentLoop;
  private busy = false;
  /** Bumped by reset(); a step that resolves under an older generation belongs to a discarded world. */
  private generation = 0;
  /** One per generation; reset() aborts it so the old world's brain request does not run on. */
  private aborter = new AbortController();

  private agent!: Phaser.GameObjects.Container;
  private screen!: Phaser.GameObjects.Rectangle;
  private screenText!: Phaser.GameObjects.Text;
  private hud!: Phaser.GameObjects.Text;
  private logText!: Phaser.GameObjects.Text;
  private log: string[] = [];

  constructor(private readonly brains: Record<string, Brain>, private brainId: string) {
    super('hq');
  }

  create(): void {
    this.drawRoom();
    this.agent = this.add.container(WAYPOINT_X.bay, FLOOR_Y - 24, [
      this.add.circle(0, 0, 16, COLOURS.agent),
      this.add.triangle(0, -20, -8, 0, 8, 0, 0, -12, COLOURS.agent),
    ]);

    this.hud = this.add.text(24, 20, '', { fontFamily: 'monospace', fontSize: '14px', color: '#c8d6e5' });
    this.logText = this.add.text(24, 400, '', { fontFamily: 'monospace', fontSize: '13px', color: '#8fa3b8' });

    this.input.keyboard?.on('keydown', (e: KeyboardEvent) => {
      const ids = Object.keys(this.brains);
      const picked = ids[Number(e.key) - 1];
      if (picked) this.setBrain(picked);
      if (e.key === 'r') this.reset();
    });

    this.reset();
    this.time.addEvent({ delay: TICK_MS, loop: true, callback: () => void this.tick().catch((err: unknown) => this.report(err)) });
  }

  private reset(): void {
    // Orphan any step still in flight: its brain request is aborted, its result dropped and its busy flag no longer gates the new world.
    this.generation += 1;
    this.aborter.abort();
    this.aborter = new AbortController();
    this.busy = false;
    this.world = new World('bay');
    this.api = new CapabilityApi(this.world);
    this.loop = new AgentLoop(this.api, this.brainFor(this.brainId));
    this.tweens.killTweensOf(this.agent);
    this.agent.setPosition(WAYPOINT_X.bay, FLOOR_Y - 24);
    this.renderTerminal('idle');
    this.log = [];
    this.pushLog('world reset');
    this.renderHud();
  }

  private setBrain(id: string): void {
    this.brainId = id;
    this.loop.brain = this.brainFor(id);
    this.pushLog(`brain -> ${id}`);
    this.renderHud();
  }

  private brainFor(id: string): Brain {
    const brain = this.brains[id];
    if (!brain) throw new Error(`unknown brain ${id}`);
    return brain;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    const generation = this.generation;
    const { signal } = this.aborter;
    this.busy = true;
    try {
      const step = await this.loop.step(signal);
      // r was pressed while the brain was deciding: the step happened in the old world, so drop it.
      if (generation === this.generation) this.present(step);
    } catch (err) {
      // A failure after r belongs to the old world too, so it stays out of the new one's log.
      if (generation === this.generation) throw err;
      console.debug('stale tick failed', err);
    } finally {
      // A stale step must not clear the flag of a step running in the new world.
      if (generation === this.generation) this.busy = false;
    }
  }

  private report(err: unknown): void {
    console.error('tick failed', err);
    this.pushLog(`TICK FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }

  private present(step: StepRecord): void {
    const e = step.event;
    this.pushLog(`${describe(e)}  (${Math.round(step.decideMs)} ms)`);
    if (e.type === 'moved') {
      this.tweens.add({ targets: this.agent, x: WAYPOINT_X[e.to], duration: TICK_MS * 0.8, ease: 'Sine.easeInOut' });
    } else if (e.type === 'interacted') {
      this.renderTerminal(e.state);
    } else if (e.type === 'rejected') {
      this.cameras.main.shake(120, 0.004);
    }
    this.renderHud();
  }

  private renderHud(): void {
    const p = this.api.perceive();
    this.hud.setText([
      'ALLOGAIA · STA HQ · NOR-491 prototype',
      `brain: ${this.brainId}   at: ${p.agent.at}   actions left: ${p.agent.actionsLeft}   tick: ${p.tick}`,
      `keys: ${Object.keys(this.brains).map((id, i) => `${i + 1}=${id}`).join('  ')}  r=reset`,
    ]);
  }

  private renderTerminal(state: TerminalState): void {
    this.screen.setFillStyle(COLOURS.screen[state]);
    this.screenText.setText(state === 'mission-listed' ? 'EXPLORE\nThe Hollow' : state === 'inspected' ? 'READY' : '');
  }

  private drawRoom(): void {
    this.add.rectangle(480, FLOOR_Y + 20, 820, 8, COLOURS.floor);
    for (const [id, x] of Object.entries(WAYPOINT_X)) {
      this.add.rectangle(x, FLOOR_Y + 8, 40, 4, COLOURS.marker);
      this.add.text(x, FLOOR_Y + 30, id, { fontFamily: 'monospace', fontSize: '12px', color: '#5b6b7d' }).setOrigin(0.5, 0);
    }
    const tx = WAYPOINT_X.terminal + 70;
    this.add.rectangle(tx, FLOOR_Y - 40, 70, 110, COLOURS.terminalBody);
    this.screen = this.add.rectangle(tx, FLOOR_Y - 60, 56, 44, COLOURS.screen.idle);
    this.screenText = this.add
      .text(tx, FLOOR_Y - 60, '', { fontFamily: 'monospace', fontSize: '10px', color: '#0b0f14', align: 'center' })
      .setOrigin(0.5);
    this.add.text(tx, FLOOR_Y - 112, 'mission terminal', { fontFamily: 'monospace', fontSize: '12px', color: '#5b6b7d' }).setOrigin(0.5, 1);
  }

  private pushLog(line: string): void {
    this.log = [...this.log, line].slice(-7);
    this.logText.setText(this.log);
  }
}

function describe(e: WorldEvent): string {
  switch (e.type) {
    case 'moved':
      return `moved ${e.from} -> ${e.to}`;
    case 'interacted':
      return `${e.verb} ${e.target} -> ${e.state}`;
    case 'waited':
      return 'waited';
    case 'rejected':
      return `REJECTED: ${e.reason}`;
  }
}
