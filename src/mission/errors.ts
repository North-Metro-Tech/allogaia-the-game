/** Why the mission engine refused a command. Internal: the gate maps these to coarse public codes. */
export class MissionError extends Error {
  constructor(
    readonly code:
      | 'unknown_mission'
      | 'wrong_phase'
      | 'approval_required'
      | 'invalid_event'
      | 'log_corrupt'
      | 'conflict'
      | 'over_capacity'
      | 'insufficient_materials'
      | 'craft_cap',
    message: string,
  ) {
    super(message);
  }
}
