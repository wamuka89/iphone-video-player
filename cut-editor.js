import { emptyCut, normalizeCut, timeline } from './cuts.js';
import { saveCut } from './storage.js';

const byId = (id) => document.getElementById(id);

function time(value) {
  const tenths = Math.round(value * 10);
  const minutes = Math.floor(tenths / 600);
  return minutes + ':' + String(Math.floor(tenths / 10) % 60).padStart(2, '0') + '.' + tenths % 10;
}

export function setupCutEditor(player, status) {
  const editor = byId('cut-editor');
  const toggle = byId('cut-open');
  const slider = byId('cut-position');
  const rangeEnd = byId('cut-range-end');
  const save = byId('cut-save');
  let draft;
  let rangeStart;
  const report = (message, error) => status('cut-status', message, error);

  function sync() {
    const { duration, position } = player;
    toggle.disabled = !player.url || !Number.isFinite(duration) || duration <= 0;
    if (!editor.hidden && !toggle.disabled) {
      slider.max = duration;
      slider.value = position;
      byId('cut-time').textContent = time(position) + ' / ' + time(duration);
    }
  }

  function render() {
    byId('cut-edges').textContent = '開始 ' + time(draft.start) + ' ／ 終了 ' + time(draft.end ?? player.duration);
    rangeEnd.disabled = rangeStart === undefined;
    const point = byId('cut-range-point');
    point.hidden = rangeStart === undefined;
    point.textContent = point.hidden ? '' : '飛ばす区間の始め ' + time(rangeStart);
    byId('cut-ranges').replaceChildren(...draft.ranges.map(([from, to], index) => {
      const row = document.createElement('li');
      row.className = 'row station-row';
      const label = document.createElement('span');
      label.textContent = time(from) + ' 〜 ' + time(to);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '削除';
      remove.setAttribute('aria-label', label.textContent + 'の区間を削除');
      remove.onclick = () => {
        draft.ranges.splice(index, 1);
        render();
      };
      row.append(label, remove);
      return row;
    }));
  }

  function close() {
    if (editor.hidden) return;
    editor.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    player.setCutEditing(false);
  }

  toggle.onclick = () => {
    if (!editor.hidden) { close(); return; }
    if (toggle.disabled) return;
    draft = structuredClone(player.cut ?? emptyCut());
    rangeStart = undefined;
    player.setCutEditing(true);
    editor.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    report('');
    render();
    sync();
  };
  slider.oninput = () => {
    player.seek(player.active, slider.valueAsNumber);
    byId('cut-time').textContent = time(slider.valueAsNumber) + ' / ' + time(player.duration);
  };
  byId('cut-start').onclick = () => {
    if (player.position + 0.1 > (draft.end ?? player.duration)) { report('開始位置を終了位置より前にしてください。', true); return; }
    draft.start = player.position;
    report('');
    render();
  };
  byId('cut-end').onclick = () => {
    if (player.position < draft.start + 0.1) { report('終了位置を開始位置より後にしてください。', true); return; }
    draft.end = player.position;
    report('');
    render();
  };
  byId('cut-range-start').onclick = () => {
    rangeStart = player.position;
    report('');
    render();
  };
  rangeEnd.onclick = () => {
    if (rangeStart === undefined || player.position < rangeStart + 0.1) { report('飛ばす区間の終わりを始めより後にしてください。', true); return; }
    draft.ranges.push([rangeStart, player.position]);
    draft.ranges = normalizeCut(draft, player.duration).ranges;
    rangeStart = undefined;
    report('');
    render();
  };
  byId('cut-reset').onclick = () => {
    draft = emptyCut();
    rangeStart = undefined;
    report('');
    render();
  };
  byId('cut-cancel').onclick = close;
  save.onclick = async () => {
    const { id, duration } = player;
    const cut = normalizeCut(draft, duration);
    if (timeline(cut, duration).duration < Math.min(0.1, duration)) {
      report('再生する区間を残してください。', true);
      return;
    }
    const value = cut.start || draft.end !== null || cut.ranges.length ? { ...cut, end: draft.end === null ? null : cut.end } : null;
    save.disabled = true;
    try {
      await saveCut(id, value);
      if (player.id !== id || editor.hidden) return;
      player.updateCutTimeline(value);
      close();
    } catch (error) {
      if (player.id === id) report(error.message, true);
    } finally { save.disabled = false; }
  };
  return { sync, close };
}
