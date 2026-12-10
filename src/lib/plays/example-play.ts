import type { PlayTemplate } from './templates';
import type { ActionType, PlayAction, PlayObject, PlayPhase, Point2D } from './diagram-types';

// Original coaching example. Stable player IDs carry positions and possession
// between phases; defenders move with the next phase's defensive coverage.
export function createHornsSpainExample(): PlayTemplate {
  const layout: Record<string, [number, number]> = {
    '1': [500, 800], '2': [850, 250], '3': [150, 250], '4': [360, 450], '5': [640, 450],
    X1: [500, 720], X2: [790, 270], X3: [210, 270], X4: [390, 390], X5: [610, 390],
  };
  let objects: PlayObject[] = Object.entries(layout).map(([label, [x, y]]) => ({
    id: `horns-${label}`, label,
    type: label.startsWith('X') ? 'defense_player' : 'offense_player',
    position: { x, y }, size: 18,
  }));
  let owner: string | null = 'horns-1';
  const phases: PlayPhase[] = [];
  type Step = [ActionType, string, string | [number, number], boolean?];
  function addPhase(name: string, notes: string, steps: Step[], coverage: Record<string, [number, number]> = {}) {
    const positions = Object.fromEntries(objects.map(object => [object.label!, { ...object.position }]));
    const startOwner = owner;
    const actions: PlayAction[] = steps.map(([type, source, destination, simultaneous], index) => {
      const to: Point2D = typeof destination === 'string'
        ? { ...positions[destination] }
        : { x: destination[0], y: destination[1] };
      const action: PlayAction = {
        id: `horns-phase-${phases.length + 1}-action-${index + 1}`,
        type, fromObjectId: `horns-${source}`,
        toObjectId: typeof destination === 'string' && (type === 'pass' || type === 'handoff')
          ? `horns-${destination}` : undefined,
        from: { ...positions[source] }, to,
        animation: { trigger: simultaneous ? 'with_previous' : 'after_previous', durationMs: type === 'screen' ? 650 : 1100 },
      };
      if (type === 'cut' || type === 'dribble') positions[source] = { ...to };
      if (type === 'pass' || type === 'handoff') owner = action.toObjectId || owner;
      return action;
    });
    phases.push({ id: `horns-phase-${phases.length + 1}`, name, notes, objects, actions, ballOwnerObjectId: startOwner });
    objects = objects.map(object => {
      const position = coverage[object.label!];
      return { ...object, position: position ? { x: position[0], y: position[1] } : positions[object.label!] };
    });
  }

  addPhase('1. Horns entry',
    '1 enters to 4 at the left elbow, then cuts to the left wing. 3 holds the corner; 2 and 5 keep the weak side spaced. X1 follows the passer and X4 stays between 4 and the rim.',
    [['pass', '1', '4'], ['cut', '1', [180, 650]]],
    { X1: [240, 600], X4: [390, 430] });
  addPhase('2. Return pass & screen setup',
    '4 returns the ball to 1 and follows the pass to set the ball screen. 2 lifts from the weak-side corner to prepare the Spain back screen. Wait for the screener to be set before 1 attacks.',
    [['pass', '4', '1'], ['cut', '4', [330, 630]], ['cut', '2', [600, 780], true]],
    { X1: [240, 600], X2: [650, 680], X4: [360, 570] });
  addPhase('3. Ball screen & Spain back screen',
    '4 screens X1 and 1 dribbles toward the middle. 2 cuts in to back-screen X4, the roll defender. 5 clears to the right wing to take X5 out of the lane. Screeners must be stationary before contact; defenders show a trail-and-help coverage.',
    [['screen', '4', 'X1'], ['dribble', '1', [440, 480]], ['cut', '2', [410, 530], true], ['screen', '2', 'X4'], ['cut', '5', [800, 550], true]],
    { X1: [340, 520], X2: [540, 610], X4: [390, 500], X5: [710, 480] });
  addPhase('4. Roll, pocket pass & pop',
    '4 rolls down the lane. 1 makes the pocket pass after 4 clears the back screen. 2 pops back to the top as the safety outlet. Read X5: if help blocks the pocket pass, keep the ball and use 5 on the weak-side wing.',
    [['cut', '4', [500, 230]], ['pass', '1', '4'], ['cut', '2', [600, 750], true]],
    { X1: [400, 470], X2: [560, 650], X4: [450, 320], X5: [560, 220] });
  addPhase('5. Finish at the rim',
    '4 catches with two hands and finishes before X5 can close the gap. 1 stays available behind the ball; 2 is the top outlet. 3 and 5 hold their spacing. The drawn route shows the roll finish; the weak-side pass is a coaching read, not a second simultaneous ball.',
    [['shot', '4', [500, 138]]]);
  owner = null;
  addPhase('6. Finish & reset',
    'End of the example. On a miss, 4 pursues the rebound, 3 and 5 balance the floor, and 1 and 2 protect transition. Replay from Phase 1 to coach the timing of the return pass and both screens.', []);

  return {
    id: 'horns_spain', name: 'Horns Spain — screen, roll & pocket pass',
    description: 'A six-phase 5-on-5 coaching example: elbow entry, return pass, high ball screen, Spain back screen, pocket pass and rim finish. Includes five defenders, ball ownership, action timing and coaching notes for each phase. Defensive positions illustrate one coverage; adapt the reads to your team.',
    playType: 'offense', courtTemplate: 'half_court',
    tags: ['example', 'horns', 'spain', 'pick-and-roll', 'screens', '5-on-5'],
    diagram: { schemaVersion: 1, courtTemplate: 'half_court', phases },
  };
}
