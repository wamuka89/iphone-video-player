'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const bin = path.join(__dirname, 'bin');
const processes = new Set();
let youtubeProcesses = 0;
let update;
const tool = (name) => path.join(bin, name + '.exe');
const ytOptions = ['--ignore-config', '--encoding', 'utf-8', '--js-runtimes', 'node',
  '--ffmpeg-location', bin, '--socket-timeout', '15', '--retries', '2'];

function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill());
  } else child.kill();
}

function explainError(message) {
  const hints = [
    [/not a bot|Sign in to confirm you.re not/i, 'YouTube にロボット扱いされました。しばらく時間をおくか、yt-dlp を更新してから試してください。'],
    [/Private video/i, '非公開の動画です。'],
    [/members-only|Join this channel/i, 'メンバー限定の動画です。'],
    [/age.restricted|age restriction|confirm your age|inappropriate/i, '年齢制限のある動画です。'],
    [/unavailable|removed|does not exist|Incomplete YouTube ID/i, '動画が見つかりません（削除・URL違い・地域制限など）。'],
    [/Unsupported URL/i, '対応していない URL です。'],
    [/Unable to download|HTTP Error|timed out|getaddrinfo|Connection|Certificate verify/i, '通信に失敗しました。ネット接続を確認してください。'],
  ];
  return hints.find(([pattern]) => pattern.test(message))?.[1] || 'YouTube の処理に失敗しました。yt-dlp を更新して再試行してください。';
}

function run(name, args, { onLine, timeout = 180_000, error } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool(name), args, { windowsHide: true });
    processes.add(child);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeout);
    const cleanup = () => { clearTimeout(timer); processes.delete(child); };
    const stdout = [];
    let stderr = '';
    const decoder = new StringDecoder('utf8');
    let lineBuffer = '';
    child.stdout.on('data', (chunk) => {
      if (!onLine) { stdout.push(chunk); return; }
      lineBuffer += decoder.write(chunk);
      const lines = lineBuffer.split(/[\r\n]/);
      lineBuffer = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-16000); });
    child.once('error', (cause) => {
      cleanup();
      reject(new Error(`${name} を起動できません。pc/bin を確認してください。\n${cause.message}`));
    });
    child.once('close', (code) => {
      cleanup();
      if (onLine && (lineBuffer || decoder.lastNeed)) onLine(lineBuffer + decoder.end());
      if (timedOut) { reject(new Error(`${name} の応答がタイムアウトしました。`)); return; }
      if (code !== 0) {
        const details = stderr.trim().split(/\r?\n/).slice(-5).join('\n') || `終了コード ${code}`;
        const message = error || (name === 'yt-dlp' ? explainError(stderr) : `${name} で動画を処理できませんでした。`);
        reject(new Error(`${message}\n（詳細: ${details}）`));
        return;
      }
      resolve(Buffer.concat(stdout).toString('utf8').trim());
    });
  });
}

async function youtube(args, options) {
  if (update) await update.catch(() => {});
  youtubeProcesses++;
  try { return await run('yt-dlp', [...ytOptions, ...args], options); }
  finally { youtubeProcesses--; }
}

function updateYtDlp() {
  if (update) return update;
  if (youtubeProcesses) throw new Error('検索・取得の終了後に更新してください。');
  update = run('yt-dlp', ['--ignore-config', '-U']).finally(() => { update = null; });
  return update;
}

const videoId = (id) => typeof id === 'string' && /^[\w-]{11}$/.test(id);
const videoUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

function parseYoutubeUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('YouTube の URL を入力してください。'); }
  if (!['http:', 'https:'].includes(url.protocol) || !['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(url.hostname)) {
    throw new Error('YouTube の動画またはプレイリストの URL を入力してください。');
  }
  const id = url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts\/|live\/|embed\/)?([\w-]{11})\/?$/)?.[1];
  const list = url.searchParams.get('list');
  if ((url.pathname === '/playlist' || !videoId(id)) && list && /^[\w-]{2,100}$/.test(list)) {
    return { url: `https://www.youtube.com/playlist?list=${list}`, playlist: true };
  }
  if (!videoId(id)) throw new Error('YouTube の動画 ID を読み取れません。');
  return { url: videoUrl(id), playlist: false };
}

async function lookup(value, isUrl) {
  const query = String(value ?? '').trim();
  if (!query || query.length > 2048) throw new Error('検索するキーワードまたは URL を入力してください。');
  const target = isUrl ? parseYoutubeUrl(query) : { url: `ytsearch20:${query}`, playlist: false };
  const args = ['--skip-download', '-J'];
  if (!isUrl || target.playlist) args.push('--flat-playlist');
  else args.push('--no-playlist');
  const info = JSON.parse(await youtube([...args, '--', target.url]));
  return {
    playlist: target.playlist,
    title: info.title || '',
    entries: (info.entries || [info]).filter((item) => item && videoId(item.id) && item.availability !== 'private').map((item) => ({
      id: item.id, title: item.title || item.id, channel: item.channel || item.uploader || '',
      duration: Number(item.duration) || 0,
    })),
  };
}

function textTag(value) {
  return typeof value === 'string' ? value.trim().slice(0, 1024) : '';
}

async function probe(file) {
  return JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
}

async function download(job, dir, progress, height) {
  const cap = '[height<=' + height + ']';
  const avc = '[vcodec^=avc1]';
  const aac = '[acodec^=mp4a]';
  const format = [
    'bv' + cap + avc + '+ba' + aac, 'b' + cap + avc + aac,
    'bv' + cap + '+ba', 'b' + cap, 'bv+ba', 'b',
  ].join('/');
  await youtube(['--no-playlist', '--match-filter', '!is_live & live_status!=is_upcoming',
    '--no-mtime', '--newline', '--no-colors', '--write-info-json', '--merge-output-format', 'mp4/mkv',
    '-f', format, '-S', 'res:' + height, '-o', path.join(dir, 'source.%(ext)s'), '--', videoUrl(job.youtubeId)],
  { timeout: 60 * 60_000, onLine(line) {
    const percent = line.match(/^\[download\]\s+([\d.]+)%/);
    if (percent) progress(Math.max(0, Math.min(90, Math.floor(Number(percent[1]) * .9))));
  } });
  const files = await fsp.readdir(dir);
  const name = files.find((file) => /^source\.(?!info\b|part\b|ytdl\b|temp\b)\w+$/.test(file));
  if (!name) throw new Error('動画を取得できませんでした。配信中・配信予定の動画は、配信終了後に試してください。');
  const info = JSON.parse(await fsp.readFile(path.join(dir, 'source.info.json'), 'utf8'));
  const title = textTag(info.title).slice(0, 1000) || job.youtubeId;
  return { source: path.join(dir, name), title, originalName: title + '.mp4' };
}

async function prepare(job, dir, progress, height) {
  const remote = !!job.youtubeId;
  const input = remote ? await download(job, dir, progress, height) : {
    source: path.join(dir, 'upload'), title: path.parse(job.originalName).name || job.originalName,
    originalName: job.originalName,
  };
  const info = await probe(input.source);
  const video = info.streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = info.streams.find((stream) => stream.codec_type === 'audio');
  if (!video?.width || !video.height) throw new Error('映像トラックが見つかりません。');
  progress(91);
  const rotation = Number(video.side_data_list?.find((entry) => Number.isFinite(entry.rotation))?.rotation) || 0;
  const [width, pixels] = Math.abs(rotation) % 180 === 90 ? [video.height, video.width] : [video.width, video.height];
  const portraitUpload = !remote && pixels > width;
  const maxWidth = portraitUpload ? 1080 : 1920;
  const maxHeight = remote ? height : portraitUpload ? 1920 : 1080;
  const [frames, seconds] = (video.avg_frame_rate || '0/1').split('/').map(Number);
  const fps = frames / seconds;
  const copyVideo = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' &&
    video.level > 0 && video.level <= 42 && pixels <= maxHeight && width <= maxWidth && !(fps > 60);
  const copyAudio = audio?.codec_name === 'aac' && audio.profile === 'LC' && audio.channels <= 2;
  const output = path.join(dir, 'video.mp4');
  const supportedMP4 = info.format?.format_name?.split(',').includes('mp4') &&
    info.format.tags?.major_brand?.trim() !== 'qt' && video.codec_tag_string === 'avc1' && audio?.codec_tag_string === 'mp4a';
  if (copyVideo && copyAudio && supportedMP4 && (remote ? /\.mp4$/i.test(input.source) : /\.mp4$/i.test(job.originalName)) &&
      info.streams.length === 2) {
    await fsp.copyFile(input.source, output);
  } else {
    const filters = ['scale=min(' + maxWidth + '\\,iw):min(' + maxHeight + '\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2'];
    if (fps > 60) filters.push('fps=60');
    const args = ['-hide_banner', '-v', 'error', '-nostdin', '-y', '-i', input.source];
    if (!audio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
    args.push('-map', '0:' + video.index, '-map', audio ? '0:' + audio.index : '1:a:0');
    args.push(...(copyVideo ? ['-c:v', 'copy'] : [
      '-vf', filters.join(','), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast',
      '-crf', '21', '-profile:v', 'high', '-level:v', '4.2', '-maxrate', '20M', '-bufsize', '20M',
    ]));
    args.push(...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '160k', '-ac', '2', '-ar', '48000']));
    if (!audio) args.push('-shortest');
    const duration = Number(info.format?.duration || video.duration);
    await run('ffmpeg', [...args, '-progress', 'pipe:1', '-nostats', '-movflags', '+faststart', output], {
      timeout: 60 * 60_000,
      onLine(line) {
        const elapsed = Number(line.match(/^out_time_us=(\d+)$/)?.[1]) / 1_000_000;
        if (Number.isFinite(elapsed) && duration > 0) progress(Math.min(99, 91 + Math.floor(elapsed / duration * 8)));
      },
    });
  }
  return { title: input.title, name: input.title + '.mp4', originalName: input.originalName,
    type: 'video/mp4', size: (await fsp.stat(output)).size };
}

function safeName(value, fallback) {
  let name = Array.from(String(value || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim())
    .slice(0, 80).join('').replace(/[. ]+$/, '') || fallback;
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name;
  return name;
}

async function keepCopy(file, dir, metadata) {
  await fsp.mkdir(dir, { recursive: true });
  const base = safeName(metadata.title, '動画');
  for (let count = 1; ; count++) {
    const name = base + (count === 1 ? '' : ` (${count})`) + '.mp4';
    try { await fsp.copyFile(file, path.join(dir, name), fs.constants.COPYFILE_EXCL); return; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

module.exports = { lookup, prepare, updateYtDlp, videoId, keepCopy,
  version: () => run('yt-dlp', ['--ignore-config', '--version']),
  stop: () => processes.forEach(killTree) };
