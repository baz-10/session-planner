const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { create, act } = require('react-test-renderer');

global.IS_REACT_ACT_ENVIRONMENT = true;
const animationFrames = new Map();
let animationFrameId = 0;
global.window = {
  innerWidth: 1200, addEventListener() {}, removeEventListener() {},
  setTimeout() {},
  requestAnimationFrame(callback) { animationFrames.set(++animationFrameId, callback); return animationFrameId; },
  cancelAnimationFrame(id) { animationFrames.delete(id); },
  Image: class {},
};

const sourceRoot = process.env.PLAY_TEST_SOURCE_ROOT || path.resolve(__dirname, '..');
const mounted = [];
afterEach(async () => {
  await act(async () => mounted.splice(0).forEach(root => root.unmount()));
  animationFrames.clear();
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  return {
    id: 'saved-play', name: 'Saved play', team_id: 'team-a', play_type: 'offense',
    court_template: 'half_court', description: '', tags: [], version: 1,
    thumbnail_data_url: null,
    diagram: {
      schemaVersion: 1, courtTemplate: 'half_court',
      phases: [{ id: 'phase-1', name: 'Phase 1', objects: [
        { id: 'one', type: 'offense_player', label: '1', position: { x: 400, y: 650 } },
      ], actions: [] }],
    },
  };
}

// Load the production TS/TSX modules, replacing only browser/canvas boundaries.
// React still runs the real hooks, effects, handlers and state transitions.
function setup() {
  const team = { id: 'team-a', name: 'Team A' };
  const auth = { user: { id: 'coach' }, currentTeam: team, teamMemberships: [{ team, role: 'coach' }] };
  const backend = {
    row: fixture(), reads: 0, writes: [],
    read: async () => ({ data: backend.row, error: null }),
    write: async () => ({ data: { id: backend.row.id }, error: null }),
  };
  const client = { from: () => {
    let operation = 'read';
    const filters = {};
    const query = {
      select() { return query; },
      eq(key, value) { filters[key] = value; return query; },
      update(updates) { operation = 'write'; backend.writes.push({ updates, filters }); return query; },
      insert(updates) { operation = 'write'; backend.writes.push({ updates, filters }); return query; },
      single() { if (operation === 'read') { backend.reads++; return backend.read(); } return backend.write(); },
      then(resolve, reject) { return query.single().then(resolve, reject); },
    };
    return query;
  } };
  const cache = new Map();
  const router = { replace() {}, push() {} };
  function load(file) {
    if (!path.extname(file)) file += fs.existsSync(file + '.tsx') ? '.tsx' : '.ts';
    if (cache.has(file)) return cache.get(file).exports;
    const mod = new Module(file, module);
    cache.set(file, mod);
    mod.filename = file;
    mod.paths = module.paths;
    mod.require = specifier => {
      if (specifier === '@/contexts/auth-context') return { useAuth: () => auth };
      if (specifier === '@/lib/auth/supabase-browser') return { getBrowserSupabaseClient: () => client };
      if (specifier === 'next/navigation') return { useRouter: () => router };
      if (specifier === 'next/image') return 'img';
      if (specifier === '@/hooks/use-play-editor-theme') return { usePlayEditorTheme: () => ({ theme: 'hardwood', setTheme() {} }) };
      if (specifier === '@/components/ui/toast') return new Proxy({}, { get: (_, name) => name });
      if (specifier === 'react-konva/lib/ReactKonvaCore') return new Proxy({}, { get: (_, name) => name });
      if (specifier.startsWith('konva/')) return {};
      if (specifier.startsWith('@/')) return load(path.join(sourceRoot, 'src', specifier.slice(2)));
      if (specifier.startsWith('.')) return load(path.resolve(path.dirname(file), specifier));
      return require(specifier);
    };
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: file,
    }).outputText;
    mod._compile(code, file);
    return mod.exports;
  }
  const { PlayEditor } = load(path.join(sourceRoot, 'src/components/plays/play-editor'));
  let root;
  const render = async (props = { playId: 'saved-play' }) => {
    await act(async () => {
      if (root) root.update(React.createElement(PlayEditor, props));
      else { root = create(React.createElement(PlayEditor, props)); mounted.push(root); }
    });
    return root;
  };
  return { auth, backend, render, load, get root() { return root; } };
}

function text(node) {
  if (typeof node === 'string') return node;
  return (node.children || []).map(text).join('');
}
function button(root, name) {
  return root.root.findAllByType('button').find(node => text(node) === name);
}
function nameField(root) {
  return root.root.findAllByType('input').find(node => node.props.placeholder === 'Trans Pin into Thumbs Side');
}

test('an existing play cannot be edited or created while its read is pending', async () => {
  const env = setup();
  const read = deferred();
  env.backend.read = () => read.promise;
  const root = await env.render();
  assert.equal(root.root.findAllByType('input').length, 0);
  assert.equal(button(root, 'Create play'), undefined);
  assert.match(text(root.toJSON()), /Loading play/);
  await act(async () => read.resolve({ data: env.backend.row, error: null }));
  assert.equal(nameField(root).props.value, 'Saved play');
  assert.ok(button(root, 'Save play'));
  assert.equal(env.backend.writes.length, 0);
});

test('a team metadata refresh retains unsaved edits and does not reload the diagram', async () => {
  const env = setup();
  const root = await env.render();
  await act(async () => nameField(root).props.onChange({ target: { value: 'Unsaved edit' } }));
  env.auth.currentTeam = { ...env.auth.currentTeam, name: 'Renamed team' };
  await env.render();
  assert.equal(env.backend.reads, 1);
  assert.equal(nameField(root).props.value, 'Unsaved edit');
  assert.match(text(root.toJSON()), /Unsaved changes/);
});

test('invalid stored diagrams cannot be replaced by a blank editable phase', async () => {
  const env = setup();
  env.backend.row.diagram.schemaVersion = 99;
  const root = await env.render();
  assert.equal(root.root.findAllByType('input').length, 0);
  assert.match(text(root.toJSON()), /saved diagram could not be opened/i);
  assert.equal(button(root, 'Save play'), undefined);
});

test('loading waits for a selected team and recovers when the team arrives', async () => {
  const env = setup();
  const team = env.auth.currentTeam;
  env.auth.currentTeam = null;
  const root = await env.render();
  assert.match(text(root.toJSON()), /Loading play/);
  env.auth.currentTeam = team;
  await env.render();
  assert.equal(nameField(root).props.value, 'Saved play');
});

test('a pending save locks edits and duplicate requests; success preserves diagram data', async () => {
  const env = setup();
  const write = deferred();
  env.backend.write = () => write.promise;
  const root = await env.render();
  await act(async () => nameField(root).props.onChange({ target: { value: 'Saved edit' } }));
  const save = button(root, 'Save play').props.onClick;
  let pending;
  await act(async () => { pending = save(); void save(); });
  assert.equal(env.backend.writes.length, 1);
  assert.equal(nameField(root).props.disabled, true);
  assert.equal(button(root, 'Saving...').props.disabled, true);
  // Compare the JSON payload sent over the network (undefined optional fields are omitted).
  assert.deepEqual(JSON.parse(JSON.stringify(env.backend.writes[0].updates.diagram)), env.backend.row.diagram);
  assert.equal(env.backend.writes[0].filters.team_id, 'team-a');
  await act(async () => { write.resolve({ data: { id: 'saved-play' }, error: null }); await pending; });
  assert.match(text(root.toJSON()), /All changes saved/);
});

test('a save with no returned row stays dirty and reports failure', async () => {
  const env = setup();
  env.backend.write = async () => ({ data: null, count: null, error: null });
  const root = await env.render();
  await act(async () => nameField(root).props.onChange({ target: { value: 'Keep this edit' } }));
  await act(async () => button(root, 'Save play').props.onClick());
  assert.match(text(root.toJSON()), /Unsaved changes/);
  assert.match(text(root.toJSON()), /Save failed/);
});

test('a rejected save retains edits and permits retry', async () => {
  const env = setup();
  env.backend.write = async () => ({ data: null, error: { message: 'Permission denied' } });
  const root = await env.render();
  await act(async () => nameField(root).props.onChange({ target: { value: 'Retry this edit' } }));
  await act(async () => button(root, 'Save play').props.onClick());
  assert.match(text(root.toJSON()), /Unsaved changes/);
  assert.equal(nameField(root).props.value, 'Retry this edit');
  assert.equal(button(root, 'Save play').props.disabled, false);
});

test('dragging a player moves attached action endpoints and persists the result', async () => {
  const env = setup();
  const phase = env.backend.row.diagram.phases[0];
  phase.objects.push({ id: 'two', type: 'offense_player', label: '2', position: { x: 700, y: 300 } });
  phase.actions = [
    { id: 'cut', type: 'cut', fromObjectId: 'one', from: { x: 400, y: 650 }, to: { x: 500, y: 200 } },
    { id: 'pass', type: 'pass', fromObjectId: 'two', toObjectId: 'one', from: { x: 700, y: 300 }, to: { x: 400, y: 650 } },
    { id: 'later-screen', type: 'screen', fromObjectId: 'one', from: { x: 500, y: 200 }, to: { x: 550, y: 200 } },
  ];
  const root = await env.render();
  const token = root.root.findByProps({ name: 'token-one' });
  assert.equal(token.props.draggable, true);
  assert.equal(token.findByType('Text').props.text, '1');
  await act(async () => token.props.onDragEnd({ target: { x: () => 360, y: () => 360 } }));
  await act(async () => button(root, 'Save play').props.onClick());
  const saved = env.backend.writes[0].updates.diagram.phases[0];
  assert.deepEqual(saved.objects[0].position, { x: 500, y: 500 });
  assert.deepEqual(saved.actions[0].from, { x: 500, y: 500 });
  assert.deepEqual(saved.actions[0].to, { x: 500, y: 200 });
  assert.deepEqual(saved.actions[1].to, { x: 500, y: 500 });
  assert.deepEqual(saved.actions[1].from, { x: 700, y: 300 });
  assert.deepEqual(saved.actions[2].from, { x: 500, y: 200 });
});

test('a new pass points to its selected receiver', async () => {
  const env = setup();
  env.backend.row.diagram.phases[0].objects.push({ id: 'two', type: 'offense_player', label: '2', position: { x: 700, y: 300 } });
  const root = await env.render();
  await act(async () => button(root, 'Pass').props.onClick());
  assert.equal(button(root, 'Remove Object').props.disabled, true);
  assert.equal(button(root, 'Remove Action').props.disabled, false);
  await act(async () => button(root, 'Save play').props.onClick());
  const action = env.backend.writes[0].updates.diagram.phases[0].actions[0];
  assert.equal(action.toObjectId, 'two');
  assert.deepEqual(action.to, { x: 700, y: 300 });
});

test('dragging a pass endpoint changes its receiver and detaches it in empty space', async () => {
  const env = setup();
  const phase = env.backend.row.diagram.phases[0];
  phase.objects.push(
    { id: 'two', type: 'offense_player', label: '2', position: { x: 700, y: 300 } },
    { id: 'three', type: 'offense_player', label: '3', position: { x: 200, y: 200 } },
  );
  phase.actions = [{ id: 'pass', type: 'pass', fromObjectId: 'one', toObjectId: 'two', from: { x: 400, y: 650 }, to: { x: 700, y: 300 } }];
  const root = await env.render();
  const handle = () => root.root.findAllByType('Circle').find(node => node.props.name === 'action-handle-pass-to');
  await act(async () => handle().props.onDragEnd({ target: { x: () => 145, y: () => 145 } }));
  await act(async () => button(root, 'Save play').props.onClick());
  const attached = env.backend.writes[0].updates.diagram.phases[0].actions[0];
  assert.equal(attached.toObjectId, 'three');
  assert.deepEqual(attached.to, { x: 200, y: 200 });
  await act(async () => handle().props.onDragEnd({ target: { x: () => 600, y: () => 600 } }));
  await act(async () => button(root, 'Save play').props.onClick());
  const detached = env.backend.writes[1].updates.diagram.phases[0].actions[0];
  assert.equal(detached.toObjectId, undefined);
  assert.equal(detached.to.x, (600 / 720) * 1000);
});

test('a pass receiver grip is above players and previews a drag before one undoable save', async () => {
  const env = setup();
  const phase = env.backend.row.diagram.phases[0];
  phase.objects.push(
    { id: 'four', type: 'offense_player', label: '4', position: { x: 700, y: 300 } },
    { id: 'three', type: 'offense_player', label: '3', position: { x: 200, y: 200 } },
  );
  phase.actions = [{ id: 'pass', type: 'pass', fromObjectId: 'one', toObjectId: 'four', from: { x: 400, y: 650 }, to: { x: 700, y: 300 } }];
  const root = await env.render();
  const layers = root.root.findAllByType('Layer');
  const handle = () => root.root.findAllByType('Circle').find(node => node.props.name === 'action-handle-pass-to');
  assert.equal(layers.at(-1).props.name, 'action-handles');
  assert.ok(layers.at(-1).findAllByType('Circle').includes(handle()));
  assert.ok(Math.hypot(handle().props.x - 504, handle().props.y - 216) > 20);
  assert.ok(handle().props.hitStrokeWidth >= 18);
  const event = { target: { x: () => 144, y: () => 144 } };
  await act(async () => handle().props.onDragStart({ cancelBubble: false }));
  await act(async () => handle().props.onDragMove(event));
  const arrow = root.root.findAllByType('Arrow').find(node => node.props.name === 'action-pass');
  assert.deepEqual(arrow.props.points, [288, 468, 144, 144]);
  assert.equal(env.backend.writes.length, 0);
  await act(async () => handle().props.onDragEnd(event));
  await act(async () => button(root, 'Save play').props.onClick());
  assert.equal(env.backend.writes[0].updates.diagram.phases[0].actions[0].toObjectId, 'three');
  assert.deepEqual(env.backend.writes[0].updates.diagram.phases[0].objects, phase.objects);
  await act(async () => button(root, 'Undo').props.onClick());
  await act(async () => button(root, 'Save play').props.onClick());
  assert.equal(env.backend.writes[1].updates.diagram.phases[0].actions[0].toObjectId, 'four');
});

test('a created play keeps its identity while navigation is pending', async () => {
  const env = setup();
  env.backend.row.id = 'new-id';
  env.backend.write = async () => ({ data: env.backend.row, error: null });
  const root = await env.render({});
  await act(async () => button(root, 'Create play').props.onClick());
  assert.ok(button(root, 'Save play'));
  await act(async () => button(root, 'Save play').props.onClick());
  assert.equal(env.backend.writes[1].filters.id, 'new-id');
});

test('undo and redo restore edits without losing the saved row identity', async () => {
  const env = setup();
  const root = await env.render();
  assert.equal(button(root, 'Undo').props.disabled, true);
  await act(async () => nameField(root).props.onChange({ target: { value: 'New name' } }));
  await act(async () => button(root, 'Save play').props.onClick());
  await act(async () => button(root, 'Undo').props.onClick());
  assert.equal(nameField(root).props.value, 'Saved play');
  assert.ok(button(root, 'Save play'));
  await act(async () => button(root, 'Redo').props.onClick());
  assert.equal(nameField(root).props.value, 'New name');
  await act(async () => button(root, 'Save play').props.onClick());
  assert.equal(env.backend.writes[1].updates.version, 3);
});

test('the complex example has six valid phases, five defenders and coherent possession', async () => {
  const env = setup();
  const { getTemplateById } = env.load(path.join(sourceRoot, 'src/lib/plays/templates'));
  const { validateBasketballPlayDocument } = env.load(path.join(sourceRoot, 'src/lib/plays/diagram-validation'));
  const { compilePlayPlayback } = env.load(path.join(sourceRoot, 'src/lib/plays/play-animation'));
  const template = getTemplateById('horns_spain');
  assert.equal(template.id, 'horns_spain');
  assert.deepEqual(validateBasketballPlayDocument(template.diagram), { valid: true });
  const phases = template.diagram.phases;
  assert.equal(phases.length, 6);
  for (const phase of phases) {
    assert.equal(phase.objects.filter(object => object.type === 'defense_player').length, 5);
    assert.equal(new Set(phase.objects.map(object => object.id)).size, 10);
    assert.ok(phase.notes.length > 80);
    for (const action of phase.actions) {
      assert.ok(phase.objects.some(object => object.id === action.fromObjectId));
      if (action.type === 'pass') assert.ok(phase.objects.some(object => object.id === action.toObjectId));
    }
  }
  const compiled = compilePlayPlayback(template.diagram);
  assert.equal(compiled.transitions.length, 5);
  assert.deepEqual(compiled.phaseStartOwners, ['horns-1', 'horns-4', 'horns-1', 'horns-1', 'horns-4', null]);
  assert.ok(compiled.transitions.every(transition => transition.warnings.length === 0));
  assert.equal(phases.flatMap(phase => phase.actions).filter(action => action.type === 'screen').length, 2);
  assert.equal(phases.flatMap(phase => phase.actions).filter(action => action.type === 'pass').length, 3);
});

test('the full example and phase coaching notes survive create and reopen', async () => {
  const env = setup();
  env.backend.write = async () => ({ data: { ...env.backend.row, id: 'created' }, error: null });
  const root = await env.render({ initialTemplateId: 'horns_spain' });
  const notes = root.root.findAllByType('textarea').find(node => node.props['aria-label'] === 'Phase coaching notes');
  assert.match(notes.props.value, /enters to 4/);
  await act(async () => button(root, 'Create play').props.onClick());
  const saved = JSON.parse(JSON.stringify(env.backend.writes[0].updates));
  assert.equal(saved.diagram.phases.length, 6);
  assert.ok(saved.diagram.phases.every(phase => phase.notes));
  const reopened = setup();
  reopened.backend.row = { ...saved, id: 'created', version: 1 };
  const next = await reopened.render({ playId: 'created' });
  assert.equal(nameField(next).props.value, saved.name);
  const reopenedNotes = next.root.findAllByType('textarea').find(node => node.props['aria-label'] === 'Phase coaching notes');
  assert.equal(reopenedNotes.props.value, saved.diagram.phases[0].notes);
});

test('full playback ends on the final phase instead of leaving the penultimate phase selected', async () => {
  const env = setup();
  const root = await env.render({ initialTemplateId: 'horns_spain' });
  await act(async () => button(root, 'Play animation').props.onClick());
  const frame = async time => {
    await act(async () => {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      callbacks.forEach(callback => callback(time));
    });
  };
  await frame(0);
  await frame(30000);
  const notes = root.root.findAllByType('textarea').find(node => node.props['aria-label'] === 'Phase coaching notes');
  assert.match(notes.props.value, /^End of the example/);
  assert.equal(button(root, 'Play animation').props.disabled, false);
  assert.equal(button(root, 'Next').props.disabled, true);
});

test('adding the next phase selects it and remains editable', async () => {
  const env = setup();
  const root = await env.render();
  await act(async () => button(root, 'Next phase').props.onClick());
  assert.ok(text(root.toJSON()).includes('Phase 2 — coaching notes'));
  const notes = root.root.findAllByType('textarea').find(node => node.props['aria-label'] === 'Phase coaching notes');
  assert.equal(notes.props.disabled, false);
});

test('the timeline seeks inside a pass, across phases, and to the last diagram', async () => {
  const env = setup();
  const root = await env.render({ initialTemplateId: 'horns_spain' });
  await act(async () => button(root, 'Watch play').props.onClick());
  const slider = () => root.root.findByProps({ id: 'animation-timeline' });
  const seek = async (value) => act(async () => slider().props.onChange({ target: { value } }));
  const status = () => text(root.root.findByProps({ role: 'status' }));
  const ball = () => root.root.findByProps({ name: 'possession-ball' }).props;

  await act(async () => button(root, 'Play animation').props.onClick());
  await seek(550);
  assert.equal(status(), 'Paused · Phase 1 of 6');
  // The 1,100 ms opening pass runs from (500, 800) to (360, 450).
  assert.ok(Math.abs(ball().x - 309.6) < 0.01);
  assert.ok(Math.abs(ball().y - 450) < 0.01);
  assert.equal(slider().props.value, 550);
  const speed = root.root.findAllByType('select').find(node => node.props.value === 1);
  await act(async () => speed.props.onChange({ target: { value: '2' } }));
  assert.equal(slider().props.value, 550);
  assert.ok(Math.abs(ball().x - 309.6) < 0.01);
  await act(async () => button(root, 'Resume animation').props.onClick());
  assert.equal(status(), 'Playing · Phase 1 of 6');
  assert.equal(slider().props.value, 550);

  await seek(2750);
  assert.equal(status(), 'Paused · Phase 2 of 6');
  await seek(slider().props.max);
  assert.equal(status(), 'Paused · Phase 6 of 6');
  assert.equal(button(root, 'Next').props.disabled, true);
  await seek(0);
  assert.equal(status(), 'Paused · Phase 1 of 6');
  assert.equal(env.backend.writes.length, 0);
});

test('Watch play opens paused and phase navigation seeks without changing the play', async () => {
  const env = setup();
  const root = await env.render({ initialTemplateId: 'horns_spain' });
  await act(async () => button(root, 'Watch play').props.onClick());
  assert.equal(button(root, 'Pass'), undefined);
  const notes = () => root.root.findAllByType('textarea').find(node => node.props['aria-label'] === 'Phase coaching notes');
  assert.equal(notes().props.disabled, true);
  const status = () => text(root.root.findByProps({ role: 'status' }));
  assert.equal(status(), 'Paused · Phase 1 of 6');
  await act(async () => button(root, 'Next').props.onClick());
  assert.equal(status(), 'Paused · Phase 2 of 6');
  await act(async () => button(root, 'Play animation').props.onClick());
  assert.equal(status(), 'Playing · Phase 2 of 6');
  await act(async () => button(root, 'Next').props.onClick());
  assert.equal(status(), 'Playing · Phase 3 of 6');
  await act(async () => button(root, 'Prev').props.onClick());
  assert.equal(status(), 'Playing · Phase 2 of 6');
  await act(async () => button(root, 'Restart').props.onClick());
  assert.equal(status(), 'Playing · Phase 1 of 6');
  await act(async () => button(root, 'Pause animation').props.onClick());
  await act(async () => button(root, 'Next').props.onClick());
  assert.equal(status(), 'Paused · Phase 2 of 6');
  await act(async () => button(root, 'Restart').props.onClick());
  assert.equal(status(), 'Paused · Phase 1 of 6');
  assert.equal(button(root, 'Prev').props.disabled, true);
  await act(async () => button(root, 'Next').props.onClick());
  await act(async () => button(root, 'Edit play').props.onClick());
  assert.equal(notes().props.disabled, false);
  assert.match(notes().props.value, /^4 returns the ball/);
  assert.ok(button(root, 'Pass'));
  assert.equal(env.backend.writes.length, 0);
});

test('dragging the possession ball sets the phase owner without moving players or changing passes', async () => {
  const env = setup();
  const phase = env.backend.row.diagram.phases[0];
  phase.objects.push({ id: 'three', type: 'offense_player', label: '3', position: { x: 700, y: 300 } });
  phase.actions = [{ id: 'pass', type: 'pass', fromObjectId: 'one', toObjectId: 'three',
    from: { x: 400, y: 650 }, to: { x: 700, y: 300 } }];
  const root = await env.render();
  const ball = () => root.root.findByProps({ name: 'possession-ball' });
  const drop = async (x, y) => {
    let position = { x, y };
    await act(async () => ball().props.onDragEnd({ target: {
      position: next => next ? (position = next) : position,
    } }));
  };
  await drop(600, 600);
  assert.equal(button(root, 'Undo').props.disabled, true);
  await drop(504, 216);
  assert.equal(root.root.findByProps({ 'aria-label': 'Phase ball owner' }).props.value, 'three');
  await act(async () => button(root, 'Save play').props.onClick());
  const saved = env.backend.writes[0].updates.diagram.phases[0];
  assert.equal(saved.ballOwnerObjectId, 'three');
  assert.deepEqual(saved.objects, phase.objects);
  assert.deepEqual(saved.actions, phase.actions.map(action => ({ ...action, animation: undefined })));
  await act(async () => button(root, 'Remove ball').props.onClick());
  assert.equal(root.root.findAllByProps({ name: 'possession-ball' }).length, 0);
  await act(async () => button(root, 'Give ball').props.onClick());
  assert.equal(ball().props.draggable, true);
});

test('the ball travels between passer and receiver at the scheduled speed', () => {
  const env = setup();
  const { compilePlayPlayback, getTransitionFrame } = env.load(path.join(sourceRoot, 'src/lib/plays/play-animation'));
  const doc = fixture().diagram;
  doc.phases[0].ballOwnerObjectId = 'one';
  doc.phases[0].objects.push({ id: 'two', type: 'offense_player', position: { x: 700, y: 300 } });
  doc.phases[0].actions = [{ id: 'pass', type: 'pass', fromObjectId: 'one', toObjectId: 'two',
    from: { x: 400, y: 650 }, to: { x: 700, y: 300 }, animation: { trigger: 'after_previous', durationMs: 1000 } }];
  doc.phases.push({ ...doc.phases[0], id: 'phase-2', actions: [], ballOwnerObjectId: 'two' });
  const transition = compilePlayPlayback(doc).transitions[0];
  const middle = getTransitionFrame(transition, 500);
  assert.equal(middle.ballInFlight, true);
  assert.deepEqual(middle.ballPosition, { x: 550, y: 475 });
  const received = getTransitionFrame(transition, 1000);
  assert.equal(received.ballInFlight, false);
  assert.equal(received.ballOwnerObjectId, 'two');
  assert.deepEqual(received.ballPosition, { x: 700, y: 300 });
  assert.deepEqual(getTransitionFrame(compilePlayPlayback(doc, 2).transitions[0], 250).ballPosition, middle.ballPosition);
});

test('the ball follows a dribble and leaves the player during a shot', () => {
  const env = setup();
  const { compilePlayPlayback, getTransitionFrame } = env.load(path.join(sourceRoot, 'src/lib/plays/play-animation'));
  const doc = fixture().diagram;
  doc.phases[0].ballOwnerObjectId = 'one';
  doc.phases[0].actions = [{ id: 'dribble', type: 'dribble', fromObjectId: 'one',
    from: { x: 400, y: 650 }, to: { x: 500, y: 500 }, animation: { trigger: 'after_previous', durationMs: 1000 } }];
  doc.phases.push({ ...doc.phases[0], id: 'phase-2', actions: [] });
  let transition = compilePlayPlayback(doc).transitions[0];
  assert.deepEqual(getTransitionFrame(transition, 500).ballPosition, { x: 450, y: 575 });
  doc.phases[0].actions[0] = { ...doc.phases[0].actions[0], type: 'shot', to: { x: 500, y: 138 } };
  transition = compilePlayPlayback(doc).transitions[0];
  assert.deepEqual(getTransitionFrame(transition, 500).ballPosition, { x: 450, y: 394 });
  assert.equal(getTransitionFrame(transition, 500).ballInFlight, true);
  assert.equal(getTransitionFrame(transition, 1200).ballPosition, null);
});
