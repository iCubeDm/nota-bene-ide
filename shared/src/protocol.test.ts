import { expect, test } from 'vitest';
import { agentOf, agentPath, DRAFT_MAX, generatedImages, isAttachmentAnchor, isCutAnchor, parseClientMessage, POLYGON_MAX_POINTS, SHELL_CMD_MAX, toAnchor, type MediaAnchor } from './protocol.ts';

test('accepts a send', () => expect(parseClientMessage('{"type":"send","id":"u1","text":"hi"}')).toEqual({ type: 'send', id: 'u1', text: 'hi' }));
test('rejects bad json', () => expect(parseClientMessage('{nope')).toHaveProperty('error'));
test('rejects unknown type', () => expect(parseClientMessage('{"type":"rm -rf"}')).toEqual({ error: 'unknown message type: rm -rf' }));
test('rejects send without text', () => expect(parseClientMessage('{"type":"send","id":"u1"}')).toHaveProperty('error'));
test('permission needs boolean allow', () => expect(parseClientMessage('{"type":"permission","id":"p","allow":"yes"}')).toHaveProperty('error'));

const anchor = { source: { kind: 'message', id: 'm1' }, start: 2, end: 5, quote: 'abc', prefix: 'x', suffix: 'y' };
const comment = (over: Record<string, unknown> = {}) => ({ id: 'c1', anchor, text: 'note', status: 'pending', createdAt: 1, ...over });
const comments = (c: unknown, sessionId: unknown = null) => JSON.stringify({ type: 'comments', sessionId, items: [c] });

test('accepts a comments message with a valid comment', () => {
  const c = comment({ label: 'clarify', text: '' });
  expect(parseClientMessage(comments(c))).toEqual({ type: 'comments', sessionId: null, items: [c] });
  const f = comment({ anchor: { ...anchor, source: { kind: 'file', path: 'a/b.ts' } }, status: 'sent', sentIn: 'u1' });
  expect(parseClientMessage(comments(f))).toEqual({ type: 'comments', sessionId: null, items: [f] });
  expect(parseClientMessage('{"type":"comments","sessionId":null,"items":[]}')).toEqual({ type: 'comments', sessionId: null, items: [] });
});
test('rejects a comment with end < start', () => {
  expect(parseClientMessage(comments(comment({ anchor: { ...anchor, start: 5, end: 2 } })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ anchor: { ...anchor, start: -1 } })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ anchor: { ...anchor, end: 2.5 } })))).toHaveProperty('error');
});
test('rejects an unknown label', () => {
  expect(parseClientMessage(comments(comment({ label: 'nope' })))).toHaveProperty('error');
});
test('rejects a comment with empty text and no label, or other bad shapes', () => {
  expect(parseClientMessage(comments(comment({ text: '' })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ status: 'done' })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ anchor: { ...anchor, source: { kind: 'x' } } })))).toHaveProperty('error');
  expect(parseClientMessage('{"type":"comments","sessionId":null,"items":"no"}')).toHaveProperty('error');
});
test('with images a comment\'s text may be empty (issue 497); with none it may not', () => {
  const c = comment({ text: '', images: ['e'.repeat(64)] });
  expect(parseClientMessage(comments(c))).toStrictEqual({ type: 'comments', sessionId: null, items: [c] });
  expect(parseClientMessage(JSON.stringify({ type: 'comment-op', opId: 'o1', sessionId: null, ops: [{ op: 'add', comment: c }] }))).not.toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ text: '', images: [] })))).toHaveProperty('error');
});
test('send accepts commentIds as string[] and rejects other shapes', () => {
  expect(parseClientMessage('{"type":"send","id":"u1","text":"hi","commentIds":["c1"]}'))
    .toEqual({ type: 'send', id: 'u1', text: 'hi', commentIds: ['c1'] });
  expect(parseClientMessage('{"type":"send","id":"u1","text":"hi","commentIds":[]}'))
    .toEqual({ type: 'send', id: 'u1', text: 'hi', commentIds: [] });
  expect(parseClientMessage('{"type":"send","id":"u1","text":"hi","commentIds":"c1"}')).toHaveProperty('error');
  expect(parseClientMessage('{"type":"send","id":"u1","text":"hi","commentIds":[1]}')).toHaveProperty('error');
});
test('comments drop unknown keys on comment, anchor and source', () => {
  const dirty = comment({
    evil: 1, label: 'verify',
    anchor: { ...anchor, extra: 2, source: { kind: 'message', id: 'm1', x: 3 } },
  });
  const clean = { id: 'c1', anchor, text: 'note', label: 'verify', status: 'pending', createdAt: 1 };
  expect(parseClientMessage(comments(dirty))).toStrictEqual({ type: 'comments', sessionId: null, items: [clean] });
});
const H = 'a'.repeat(64);
test('send with images keeps only valid refs', () => {
  const send = (images: unknown) => JSON.stringify({ type: 'send', id: 'u1', text: 'hi', images });
  const ok = { id: H, mediaType: 'image/png', label: '[image 1]' };
  expect(parseClientMessage(send([{ ...ok, extra: 1 }])))
    .toStrictEqual({ type: 'send', id: 'u1', text: 'hi', images: [ok] });
  expect(parseClientMessage(send([{ ...ok, id: '../x' }]))).toHaveProperty('error');
  expect(parseClientMessage(send([{ ...ok, mediaType: 'image/heic' }]))).toHaveProperty('error');
  expect(parseClientMessage(send([{ ...ok, label: 1 }]))).toHaveProperty('error');
  expect(parseClientMessage(send('x'))).toHaveProperty('error');
});
test('genImages is a count; generatedImages: 2 for an old media comment, genImages for a new one, 0 for text', () => {
  expect(parseClientMessage(comments(comment({ genImages: 1 })))).toMatchObject({ items: [{ genImages: 1 }] });
  expect(parseClientMessage(comments(comment({ genImages: -1 })))).toHaveProperty('error');
  const media = { kind: 'media', source: { kind: 'file', path: 'a.png' }, width: 1, height: 1, shapes: [] } as never;
  expect(generatedImages({ ...(comment() as object), anchor: media } as never)).toBe(2);
  expect(generatedImages({ ...(comment() as object), anchor: media, genImages: 1 } as never)).toBe(1);
  expect(generatedImages(comment() as never)).toBe(0);
});

test('comment images are ids', () => {
  const c = comment({ images: [H] });
  expect(parseClientMessage(comments(c))).toStrictEqual({ type: 'comments', sessionId: null, items: [c] });
  expect(parseClientMessage(comments(comment({ images: ['../x'] })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ images: [H.toUpperCase()] })))).toHaveProperty('error');
});

test('a file anchor keeps its ref (branch), a string of at most 200 chars', () => {
  const src = { kind: 'file', path: 'a.md', ref: 'feature/x' };
  const c = comment({ anchor: { ...anchor, source: { ...src, junk: 1 } } });
  expect(parseClientMessage(comments(c))).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: { ...anchor, source: src } })] });
  expect(parseClientMessage(comments(comment({ anchor: { ...anchor, source: { kind: 'file', path: 'a.md', ref: 3 } } })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ anchor: { ...anchor, source: { kind: 'file', path: 'a.md', ref: 'x'.repeat(201) } } })))).toHaveProperty('error');
  const plain = comment({ anchor: { ...anchor, source: { kind: 'file', path: 'a.md' } } });
  expect(parseClientMessage(comments(plain))).toEqual({ type: 'comments', sessionId: null, items: [plain] });
});

const SID = '5f0c2a9e-7d41-4c4b-9e1a-0123456789ab';
const P = (o: unknown) => parseClientMessage(JSON.stringify(o));
test('comments carry a sessionId: string id or null, required', () => {
  expect(P({ type: 'comments', items: [] })).toHaveProperty('error');
  expect(P({ type: 'comments', sessionId: 5, items: [] })).toHaveProperty('error');
  expect(P({ type: 'comments', sessionId: SID, items: [] })).toEqual({ type: 'comments', sessionId: SID, items: [] });
});
test('model needs a model id; effort is one of the five levels; id is a short string', () => {
  expect(P({ type: 'model', model: 'sonnet' })).toEqual({ type: 'model', model: 'sonnet' });
  expect(P({ type: 'model', model: 'opus', effort: 'xhigh', id: 'a1', extra: 1 })).toEqual({ type: 'model', model: 'opus', effort: 'xhigh', id: 'a1' });
  for (const bad of [{}, { model: '' }, { model: 3 }, { model: 'x'.repeat(201) }, { model: 'a', effort: 'ultra' }, { model: 'a', effort: 3 }, { model: 'a', id: 5 }, { model: 'a', id: 'x'.repeat(65) }]) {
    expect(P({ type: 'model', ...bad })).toHaveProperty('error');
  }
});

test('mode accepts the four modes only', () => {
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) expect(P({ type: 'mode', mode })).toEqual({ type: 'mode', mode });
  expect(P({ type: 'mode', mode: 'yolo' })).toHaveProperty('error');
  expect(P({ type: 'mode' })).toHaveProperty('error');
});
test('command accepts compact and clear only', () => {
  expect(P({ type: 'command', name: 'compact' })).toEqual({ type: 'command', name: 'compact' });
  expect(P({ type: 'command', name: 'clear' })).toEqual({ type: 'command', name: 'clear' });
  expect(P({ type: 'command', name: 'rm' })).toHaveProperty('error');
  expect(P({ type: 'command' })).toHaveProperty('error');
});
test('switch needs an id (uuid or null) and an absolute dir', () => {
  expect(P({ type: 'switch', id: SID, dir: '/a/b', x: 1 })).toStrictEqual({ type: 'switch', id: SID, dir: '/a/b' });
  expect(P({ type: 'switch', id: null, dir: '/a' })).toEqual({ type: 'switch', id: null, dir: '/a' });
  expect(P({ type: 'switch', id: 'nope', dir: '/a' })).toHaveProperty('error');
  expect(P({ type: 'switch', id: '../../etc/passwd-xxxxxxxxxxxxxxxxxxxxxxx', dir: '/a' })).toHaveProperty('error');
  expect(P({ type: 'switch', id: SID, dir: 'rel/dir' })).toHaveProperty('error');
  // Windows: the wire form C:/..., and the native C:\... the server also accepts; C:x is drive-relative, not absolute
  expect(P({ type: 'switch', id: SID, dir: 'C:/Users/x/proj' })).toEqual({ type: 'switch', id: SID, dir: 'C:/Users/x/proj' });
  expect(P({ type: 'switch', id: null, dir: 'D:\\work\\proj' })).toEqual({ type: 'switch', id: null, dir: 'D:\\work\\proj' });
  expect(P({ type: 'switch', id: SID, dir: 'C:proj' })).toHaveProperty('error');
  expect(P({ type: 'switch', id: SID, dir: 'src\\a' })).toHaveProperty('error');
  expect(P({ type: 'switch', id: SID })).toHaveProperty('error');
  expect(P({ type: 'switch', dir: '/a' })).toHaveProperty('error');
});
test('restart parses', () => expect(P({ type: 'restart' })).toEqual({ type: 'restart' }));
test('permission parses; a client\'s input is dropped (it never rewrites an approved tool call)', () => {
  expect(P({ type: 'permission', id: 'p', allow: true })).toStrictEqual({ type: 'permission', id: 'p', allow: true });
  expect(P({ type: 'permission', id: 'p', allow: true, input: { plan: 'x' } })).toStrictEqual({ type: 'permission', id: 'p', allow: true });
});

test('activity and idle-compact (only a boolean on; extra keys dropped)', () => {
  expect(parseClientMessage('{"type":"activity","x":1}')).toEqual({ type: 'activity' });
  expect(parseClientMessage('{"type":"idle-compact","on":false,"x":1}')).toEqual({ type: 'idle-compact', on: false });
  expect(parseClientMessage('{"type":"idle-compact","on":"no"}')).toHaveProperty('error');
});

const mediaAnchor = (over: Record<string, unknown> = {}) => ({
  kind: 'media', source: { kind: 'file', path: 'img/a.png' }, width: 640, height: 480,
  shapes: [{ kind: 'rect', color: '#ff3b30', x: 0.1, y: 0.2, w: 0.3, h: 0.4 }], ...over,
});
const parseMedia = (a: unknown) => parseClientMessage(comments(comment({ anchor: a })));

test('parses a comment with a media anchor (rect, ellipse, arrow, pen; time; version)', () => {
  const a = mediaAnchor({
    time: 12.345, version: '"abc"',
    source: { kind: 'file', path: 'v/a.mp4', ref: 'main' },
    shapes: [
      { kind: 'rect', color: '#ff3b30', x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
      { kind: 'ellipse', color: '#ffcc00', x: 0, y: 0, w: 1, h: 1 },
      { kind: 'arrow', color: '#0a84ff', x1: 0, y1: 0.5, x2: 1, y2: 0.5 },
      { kind: 'pen', color: '#ffffff', points: [0, 0, 0.5, 0.5, 1, 1] },
      { kind: 'polygon', color: '#34c759', points: [0.1, 0.1, 0.9, 0.1, 0.5, 0.9] },
    ],
  });
  expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: a })] });
});

const rect = { kind: 'rect', color: '#ff3b30', x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
const rejectCases: [string, unknown][] = [
  ['x > 1', mediaAnchor({ shapes: [{ ...rect, x: 1.5 }] })],
  ['rect w = 0', mediaAnchor({ shapes: [{ ...rect, w: 0 }] })],
  ['rect h = 0', mediaAnchor({ shapes: [{ ...rect, h: 0 }] })],
  ['rect x + w > 1', mediaAnchor({ shapes: [{ ...rect, x: 0.8, w: 0.3 }] })],
  ['rect y + h > 1', mediaAnchor({ shapes: [{ ...rect, y: 0.9, h: 0.2 }] })],
  ['ellipse x + w > 1', mediaAnchor({ shapes: [{ ...rect, kind: 'ellipse', x: 0.5, w: 0.6 }] })],
  ['ellipse y + h > 1', mediaAnchor({ shapes: [{ ...rect, kind: 'ellipse', y: 1, h: 0.01 }] })],
  ['arrow x2 > 1', mediaAnchor({ shapes: [{ kind: 'arrow', color: '#ff3b30', x1: 0, y1: 0, x2: 2, y2: 0 }] })],
  ['arrow y1 < 0', mediaAnchor({ shapes: [{ kind: 'arrow', color: '#ff3b30', x1: 0, y1: -0.1, x2: 1, y2: 0 }] })],
  ['pen odd count', mediaAnchor({ shapes: [{ kind: 'pen', color: '#ff3b30', points: [0, 0, 0.5] }] })],
  ['pen over 20000', mediaAnchor({ shapes: [{ kind: 'pen', color: '#ff3b30', points: new Array(20002).fill(0.5) }] })],
  ['pen value < 0', mediaAnchor({ shapes: [{ kind: 'pen', color: '#ff3b30', points: [0, 0, -0.5, 0.2] }] })],
  ['polygon of 2 points (issue 447)', mediaAnchor({ shapes: [{ kind: 'polygon', color: '#ff3b30', points: [0, 0, 1, 1] }] })],
  ['polygon odd count', mediaAnchor({ shapes: [{ kind: 'polygon', color: '#ff3b30', points: [0, 0, 1, 0, 1] }] })],
  ['polygon value > 1', mediaAnchor({ shapes: [{ kind: 'polygon', color: '#ff3b30', points: [0, 0, 1.2, 0, 1, 1] }] })],
  ['polygon over POLYGON_MAX_POINTS', mediaAnchor({ shapes: [{ kind: 'polygon', color: '#ff3b30', points: new Array(2 * POLYGON_MAX_POINTS + 2).fill(0.5) }] })],
  ['polygon points not an array', mediaAnchor({ shapes: [{ kind: 'polygon', color: '#ff3b30', points: '0,0' }] })],
  ['unknown colour', mediaAnchor({ shapes: [{ ...rect, color: '#123456' }] })],
  ['unknown shape kind', mediaAnchor({ shapes: [{ ...rect, kind: 'star' }] })],
  ['width <= 0', mediaAnchor({ width: 0 })],
  ['height <= 0', mediaAnchor({ height: 0 })],
  ['source is a message', mediaAnchor({ source: { kind: 'message', id: 'm1' } })],
  ['empty ref on a file source', mediaAnchor({ source: { kind: 'file', path: 'a.png', ref: '' } })],
  ['negative time', mediaAnchor({ time: -1 })],
  ['non-finite time (NaN serialises to null)', mediaAnchor({ time: null })],
  ['version over 200 chars', mediaAnchor({ version: 'x'.repeat(201) })],
  ['scale 1 (an unscaled render has no field)', mediaAnchor({ scale: 1 })],
  ['scale 0', mediaAnchor({ scale: 0 })],
  ['scale > 1', mediaAnchor({ scale: 1.5 })],
  ['scale not a number', mediaAnchor({ scale: '0.5' })],
];
test('issue 494: a media comment without marks (the phone\'s, on the whole picture) is taken', () => {
  const c = comment({ anchor: mediaAnchor({ shapes: [] }) });
  expect(parseMedia(mediaAnchor({ shapes: [] }))).toEqual({ type: 'comments', sessionId: null, items: [c] });
});

test('issue 494: a refused comment-op keeps its opId and names the op and the field that failed', () => {
  const op = (ops: unknown, opId: unknown = 'o1') => JSON.stringify({ type: 'comment-op', opId, sessionId: null, ops });
  const ok = { op: 'add', comment: comment() };
  expect(parseClientMessage(op([ok, { op: 'add', comment: comment({ anchor: mediaAnchor({ width: 0 }) }) }])))
    .toEqual({ error: expect.stringContaining('ops[1].comment.anchor'), opId: 'o1' });
  expect(parseClientMessage(op([{ op: 'add', comment: comment({ createdAt: -1 }) }]))).toEqual({ error: expect.stringContaining('ops[0].comment.createdAt'), opId: 'o1' });
  expect(parseClientMessage(op([ok, ok, { op: 'move' }]))).toEqual({ error: expect.stringContaining('ops[2]'), opId: 'o1' });
  expect(parseClientMessage(op([]))).toEqual({ error: expect.any(String), opId: 'o1' });
  expect(parseClientMessage(op([ok], ''))).not.toHaveProperty('opId');
});

const onPage = { source: { kind: 'file', path: 'docs/map.html' }, selector: 'body>:nth-child(3)', trail: ['h2 «Map»', 'img «Town»'] };
test('issue 754: a media anchor may say which page its picture stands on', () => {
  const a = mediaAnchor({ page: onPage });
  expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: a })] });
  expect(toAnchor({ ...a, page: { ...onPage, junk: 1 } } as never)).toEqual(a);
});

test('issue 764: a snapshot of a page names what its marks cover (near); toAnchor copies it', () => {
  const shot = { source: { kind: 'file', path: 'docs/map.html' }, selector: 'body', trail: ['body'], near: ['h2 «Map»', 'p «Town hall»'] };
  const a = mediaAnchor({ page: shot });
  expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: a })] });
  const out = toAnchor(a as never) as MediaAnchor;
  expect(out.page?.near).toEqual(shot.near);
  expect(out.page?.near).not.toBe(shot.near);
});

test.each([
  ['13 near entries', { ...onPage, near: new Array(13).fill('p') }],
  ['near not a list', { ...onPage, near: 'p' }],
  ['an empty selector', { ...onPage, selector: '' }],
  ['no trail', { ...onPage, trail: [] }],
  ['13 trail entries', { ...onPage, trail: new Array(13).fill('g') }],
  ['source is a message', { ...onPage, source: { kind: 'message', id: 'm1' } }],
  ['not an object', 'docs/map.html'],
])('issue 754: rejects a media anchor\'s page: %s', (_name, page) => {
  expect(parseMedia(mediaAnchor({ page }))).toHaveProperty('error');
});

test.each(rejectCases)('rejects a media anchor: %s', (_name, a) => {
  expect(parseMedia(a)).toHaveProperty('error');
});

const pageAnchor = (over: Record<string, unknown> = {}) => ({
  kind: 'page', source: { kind: 'file', path: 'docs/map.html' }, selector: 'body>:nth-child(2)',
  trail: ['h2 «Map»', 'svg#map «Town»'], box: { x: -10, y: 5.5, w: 20, h: 30 }, near: ['g.node «Mill»'], ...over,
});

test('parses a comment with a page anchor (an element, or an area of an SVG)', () => {
  for (const a of [pageAnchor(), pageAnchor({ box: undefined, near: undefined })]) {
    const clean = JSON.parse(JSON.stringify(a));
    expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: clean })] });
  }
  expect(toAnchor({ ...pageAnchor(), junk: 1 } as never)).toEqual(pageAnchor());
});

test.each([
  ['no trail', pageAnchor({ trail: [] })],
  ['a trail entry over 300 chars', pageAnchor({ trail: ['x'.repeat(301)] })],
  ['13 near entries', pageAnchor({ near: new Array(13).fill('g') })],
  ['an empty selector', pageAnchor({ selector: '' })],
  ['a selector over 2000 chars', pageAnchor({ selector: 'x'.repeat(2001) })],
  ['a box of width 0', pageAnchor({ box: { x: 0, y: 0, w: 0, h: 1 } })],
  ['a box with NaN (null)', pageAnchor({ box: { x: null, y: 0, w: 1, h: 1 } })],
  ['source is a message', pageAnchor({ source: { kind: 'message', id: 'm1' } })],
  ['an unknown anchor kind', { ...pageAnchor(), kind: 'shape' }],
])('rejects a page anchor: %s', (_name, a) => {
  expect(parseMedia(a)).toHaveProperty('error');
});

const IMG = 'a'.repeat(64);
const attachmentAnchor = (over: Record<string, unknown> = {}) => ({
  kind: 'attachment', image: IMG, width: 1200, height: 800, scale: 0.5,
  shapes: [{ kind: 'rect', color: '#ff3b30', x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, { kind: 'pen', color: '#ffffff', points: [0, 0, 1, 1] }], ...over,
});

test('parses a comment with an attachment anchor, round trip, unknown keys dropped', () => {
  for (const a of [attachmentAnchor(), attachmentAnchor({ scale: undefined })]) {
    const clean = JSON.parse(JSON.stringify(a));
    expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: clean })] });
  }
  const out = toAnchor({ ...attachmentAnchor(), junk: 1, shapes: [{ kind: 'rect', color: '#ff3b30', x: 0, y: 0, w: 1, h: 1, junk: 2 }] } as never);
  expect(JSON.stringify(out)).not.toMatch(/junk/);
  expect(isAttachmentAnchor(out)).toBe(true);
  expect(isAttachmentAnchor(anchor as never)).toBe(false);
});

test.each([
  ['a short image id', attachmentAnchor({ image: 'abc' })],
  ['an uppercase image id', attachmentAnchor({ image: 'A'.repeat(64) })],
  ['no image', attachmentAnchor({ image: undefined })],
  ['no shapes', attachmentAnchor({ shapes: [] })],
  ['a bad shape', attachmentAnchor({ shapes: [{ kind: 'star', color: '#ff3b30' }] })],
  ['a shape outside the image', attachmentAnchor({ shapes: [{ kind: 'rect', color: '#ff3b30', x: 0.9, y: 0, w: 0.5, h: 0.5 }] })],
  ['width 0', attachmentAnchor({ width: 0 })],
  ['width null (NaN or Infinity on the wire)', attachmentAnchor({ width: null })],
  ['height null', attachmentAnchor({ height: null })],
  ['scale 1', attachmentAnchor({ scale: 1 })],
  ['scale 0', attachmentAnchor({ scale: 0 })],
  ['scale as a string', attachmentAnchor({ scale: '0.5' })],
])('rejects an attachment anchor: %s', (_name, a) => {
  expect(parseMedia(a)).toHaveProperty('error');
});

const cutAnchor = (over: Record<string, unknown> = {}) => ({
  kind: 'cut', source: { kind: 'file', path: 'edits/demo.nbcut.json' }, time: 8.25,
  clip: { id: 'c4', track: 'a1', trackName: 'Voice', src: 'media/voice.wav', srcTime: 5.5 }, ...over,
});

test('parses a comment with a cut anchor (a clip, or a moment of the timeline), unknown keys dropped', () => {
  for (const a of [cutAnchor(), cutAnchor({ clip: undefined }), cutAnchor({ clip: { id: 'c1', track: 'v1', src: 'a.png', srcTime: 0 } })]) {
    const clean = JSON.parse(JSON.stringify(a));
    expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: clean })] });
  }
  const out = toAnchor({ ...cutAnchor(), junk: 1, clip: { ...cutAnchor().clip, junk: 2 } } as never);
  expect(out).toEqual(cutAnchor());
  expect(isCutAnchor(out)).toBe(true);
  expect(isCutAnchor(anchor as never)).toBe(false);
});

test.each([
  ['negative time', cutAnchor({ time: -1 })],
  ['time null (NaN on the wire)', cutAnchor({ time: null })],
  ['no time', cutAnchor({ time: undefined })],
  ['source is a message', cutAnchor({ source: { kind: 'message', id: 'm1' } })],
  ['an empty clip id', cutAnchor({ clip: { ...cutAnchor().clip, id: '' } })],
  ['a clip id over 200 chars', cutAnchor({ clip: { ...cutAnchor().clip, id: 'x'.repeat(201) } })],
  ['no track', cutAnchor({ clip: { ...cutAnchor().clip, track: undefined } })],
  ['a track name over 300 chars', cutAnchor({ clip: { ...cutAnchor().clip, trackName: 'x'.repeat(301) } })],
  ['an empty src', cutAnchor({ clip: { ...cutAnchor().clip, src: '' } })],
  ['a src over 4096 chars', cutAnchor({ clip: { ...cutAnchor().clip, src: 'x'.repeat(4097) } })],
  ['a negative source time', cutAnchor({ clip: { ...cutAnchor().clip, srcTime: -0.5 } })],
  ['no source time', cutAnchor({ clip: { ...cutAnchor().clip, srcTime: undefined } })],
  ['a clip that is not an object', cutAnchor({ clip: 'c4' })],
  ['a newline in the track name', cutAnchor({ clip: { ...cutAnchor().clip, trackName: 'Voice\n→ x' } })],
  ['a control character in the src', cutAnchor({ clip: { ...cutAnchor().clip, src: 'a\u0000.wav' } })],
  ['a newline in the clip id', cutAnchor({ clip: { ...cutAnchor().clip, id: 'c\r4' } })],
  ['a tab in the track id', cutAnchor({ clip: { ...cutAnchor().clip, track: 'a\t1' } })],
])('rejects a cut anchor: %s', (_name, a) => {
  expect(parseMedia(a)).toHaveProperty('error');
});

test('an attachment comment generates one image (genImages overrides)', () => {
  const c = (over: Record<string, unknown>) => ({ ...comment({ anchor: attachmentAnchor() }), ...over }) as never;
  expect(generatedImages(c({}))).toBe(1);
  expect(generatedImages(c({ genImages: 2 }))).toBe(2);
});

test('a rect/ellipse may touch the far edge, with 4-decimal rounding slack (1e-4)', () => {
  for (const kind of ['rect', 'ellipse']) {
    for (const box of [{ x: 0.7, y: 0.6, w: 0.3, h: 0.4 }, { x: 0.3334, y: 0.5, w: 0.6667, h: 0.5 }, { x: 0, y: 0.00005, w: 1, h: 1 }]) {
      expect(parseMedia(mediaAnchor({ shapes: [{ kind, color: '#ff3b30', ...box }] }))).not.toHaveProperty('error');
    }
  }
});

test('a polygon (issue 447) takes 3 to POLYGON_MAX_POINTS points; toAnchor copies its points and drops unknown keys', () => {
  const poly = (n: number) => ({ kind: 'polygon', color: '#ff3b30', points: Array.from({ length: 2 * n }, (_, i) => (i % 7) / 7) });
  expect(parseMedia(mediaAnchor({ shapes: [poly(3)] }))).not.toHaveProperty('error');
  expect(parseMedia(mediaAnchor({ shapes: [poly(POLYGON_MAX_POINTS)] }))).not.toHaveProperty('error');
  expect(parseMedia(mediaAnchor({ shapes: [poly(POLYGON_MAX_POINTS + 1)] }))).toHaveProperty('error');
  const input = mediaAnchor({ shapes: [{ ...poly(3), junk: 1 }] }) as unknown as MediaAnchor;
  const out = toAnchor(input) as MediaAnchor;
  expect(out.shapes).toEqual([poly(3)]);
  expect((out.shapes[0] as { points: number[] }).points).not.toBe((input.shapes[0] as { points: number[] }).points);
});

test('toAnchor copies a media anchor deeply and drops unknown keys', () => {
  const input = {
    kind: 'media', junk: 1, source: { kind: 'file', path: 'a.png', junk: 2 }, width: 10, height: 20, time: 1.5, version: 'v',
    shapes: [
      { kind: 'pen', color: '#ff3b30', points: [0, 0, 1, 1], junk: 3 },
      { kind: 'rect', color: '#ff3b30', x: 0, y: 0, w: 1, h: 1, junk: 4 },
    ],
  } as unknown as MediaAnchor;
  const snapshot = JSON.parse(JSON.stringify(input));
  const out = toAnchor(input) as MediaAnchor;
  expect(JSON.stringify(out)).not.toMatch(/junk/);
  expect(out.shapes).not.toBe(input.shapes);
  expect(out.shapes[0]).not.toBe(input.shapes[0]);
  expect(out.source).not.toBe(input.source);
  (out.shapes[0] as { points: number[] }).points[0] = 0.9;
  (out.shapes[1] as { x: number }).x = 0.5;
  out.source.path = 'changed';
  expect(JSON.parse(JSON.stringify(input))).toEqual(snapshot);
});

test('a media anchor with a scale below 1 parses, and toAnchor keeps it', () => {
  const a = mediaAnchor({ scale: 0.75 });
  expect(parseMedia(a)).toEqual({ type: 'comments', sessionId: null, items: [comment({ anchor: a })] });
  expect(toAnchor(a as unknown as MediaAnchor)).toMatchObject({ scale: 0.75 });
  expect(toAnchor(mediaAnchor() as unknown as MediaAnchor)).not.toHaveProperty('scale');
});

test('a message anchor may name a subagent; the field survives, unknown keys do not, a bad id is refused', () => {
  const c = comment({ anchor: { ...anchor, source: { kind: 'message', id: 'm1', agent: 'toolu_01AbC' } } });
  expect(parseClientMessage(comments(c))).toEqual({ type: 'comments', sessionId: null, items: [c] });
  const extra = comment({ anchor: { ...anchor, source: { kind: 'message', id: 'm1', agent: 'toolu_01', x: 1 } } });
  const out = parseClientMessage(comments(extra)) as { items: { anchor: { source: unknown } }[] };
  expect(out.items[0]!.anchor.source).toEqual({ kind: 'message', id: 'm1', agent: 'toolu_01' });
  for (const agent of ['../x', 'a/b', '', 7, 'x'.repeat(200)]) {
    expect(parseClientMessage(comments(comment({ anchor: { ...anchor, source: { kind: 'message', id: 'm1', agent } } })))).toHaveProperty('error');
  }
});
test('an old message anchor without agent is unchanged', () => {
  expect(toAnchor(anchor as never)).toEqual(anchor);
});

import { FINISHED_CAP, orderedTasks, reduceTasks, taskKind } from './tasks.ts';
const T = (ts: number, e: object) => ({ kind: 'agent', ts, e: { t: 'task', ...e } }) as never;
test('a task keeps the call id of its start; its end keeps it as finished', () => {
  const s = reduceTasks({}, T(5, { id: 'k', phase: 'started', desc: 'd', type: 'local_agent', call: 'toolu_A' }));
  expect(s.k).toMatchObject({ call: 'toolu_A', status: 'running', kind: 'agent' });
  expect(s.k).not.toHaveProperty('end');
  expect(reduceTasks(s, T(6, { id: 'k', phase: 'done' })).k).toMatchObject({ call: 'toolu_A', status: 'done', end: 6 });
});
test('status of the end: failed and stopped come from the event; a second end changes nothing; late progress is ignored', () => {
  let s = reduceTasks({}, T(1, { id: 'a', phase: 'started', desc: 'a', type: 'local_bash' }));
  s = reduceTasks(s, T(2, { id: 'a', phase: 'done', status: 'stopped' }));
  s = reduceTasks(s, T(3, { id: 'a', phase: 'done' }));
  s = reduceTasks(s, T(4, { id: 'a', phase: 'progress', tokens: 9, tool: 'x', summary: 'y' }));
  expect(s.a).toMatchObject({ status: 'stopped', end: 2, tokens: 0, kind: 'shell' });
  expect(reduceTasks(reduceTasks({}, T(1, { id: 'b', phase: 'started', desc: 'b' })), T(2, { id: 'b', phase: 'done', status: 'failed' })).b?.status).toBe('failed');
});
test('parent is kept from the start; an unknown task id changes nothing', () => {
  const s = reduceTasks({}, T(1, { id: 'c', phase: 'started', desc: 'c', type: 'local_bash', parent: 'p' }));
  expect(s.c?.parent).toBe('p');
  expect(reduceTasks(s, T(2, { id: 'zz', phase: 'done' }))).toBe(s);
});
test('only the newest FINISHED_CAP finished tasks stay, running ones never go; replay gives the same state', () => {
  const evs = [T(1, { id: 'run', phase: 'started', desc: 'run', type: 'local_agent' })];
  for (let i = 0; i < FINISHED_CAP + 5; i++) evs.push(T(10 + 2 * i, { id: `t${i}`, phase: 'started', desc: `t${i}` }), T(11 + 2 * i, { id: `t${i}`, phase: 'done' }));
  const s = evs.reduce(reduceTasks, {} as ReturnType<typeof reduceTasks>);
  expect(Object.keys(s)).toHaveLength(FINISHED_CAP + 1);
  expect(s.t0).toBeUndefined();
  expect(s.t5).toBeDefined();
  expect(s.run?.status).toBe('running');
  expect(reduceTasks({}, { kind: 'replay', events: evs as never, ts: 0 } as never)).toEqual(s);
  expect(orderedTasks(s).map(([id]) => id).slice(0, 3)).toEqual(['run', `t${FINISHED_CAP + 4}`, `t${FINISHED_CAP + 3}`]);
});
test('a task resumed with SendMessage (another start of the same id) keeps its original call, and runs again from zero', () => {
  let s = reduceTasks({}, T(1, { id: 'k', phase: 'started', desc: 'review', type: 'local_agent', call: 'toolu_A', parent: 'p', bg: true }));
  s = reduceTasks(s, T(2, { id: 'k', phase: 'progress', tokens: 50, tool: 'Read', summary: 's' }));
  s = reduceTasks(s, T(3, { id: 'k', phase: 'done' }));
  expect(s.k).toMatchObject({ status: 'done', end: 3, tokens: 50 });
  s = reduceTasks(s, T(10, { id: 'k', phase: 'started', desc: 'review', type: 'local_agent', call: 'toolu_SendMessage' }));
  expect(s.k).toMatchObject({ call: 'toolu_A', kind: 'agent', parent: 'p', bg: true, status: 'running', start: 10, tokens: 0, tool: '', summary: '' });
  expect(s.k).not.toHaveProperty('end');
  s = reduceTasks(s, T(11, { id: 'k', phase: 'started', desc: 'review', type: 'local_agent', call: 'toolu_SendMessage2' }));
  expect(s.k?.call).toBe('toolu_A'); // a second resume too
  expect(reduceTasks(s, T(12, { id: 'k', phase: 'done' })).k).toMatchObject({ call: 'toolu_A', status: 'done', end: 12 });
});
test('a restart of a known task that had no call takes the new one; an unknown id is a plain start; replay equals the fold', () => {
  const evs = [
    T(1, { id: 'a', phase: 'started', desc: 'a' }),
    T(2, { id: 'a', phase: 'started', desc: 'a', type: 'local_agent', call: 'toolu_X' }),
    T(3, { id: 'b', phase: 'started', desc: 'b', type: 'local_agent', call: 'toolu_Y' }),
    T(4, { id: 'b', phase: 'done' }),
    T(5, { id: 'b', phase: 'started', desc: 'b', type: 'local_agent', call: 'toolu_Z' }),
  ];
  const s = evs.reduce(reduceTasks, {} as ReturnType<typeof reduceTasks>);
  expect(s.a).toMatchObject({ call: 'toolu_X', kind: 'agent' });
  expect(s.b).toMatchObject({ call: 'toolu_Y', status: 'running' });
  expect(reduceTasks({}, { kind: 'replay', events: evs as never, ts: 0 } as never)).toEqual(s);
});
test('inner (a workflow\'s agent) is kept; past the cap finished inner tasks go before any other; replay equals the fold', () => {
  const evs = [T(1, { id: 'old', phase: 'started', desc: 'old', type: 'local_agent' }), T(2, { id: 'old', phase: 'done' })];
  for (let i = 0; i < FINISHED_CAP; i++) evs.push(T(10 + 2 * i, { id: `in${i}`, phase: 'started', desc: 'x', type: 'workflow_agent', parent: 'w', inner: true }), T(11 + 2 * i, { id: `in${i}`, phase: 'done' }));
  const s = evs.reduce(reduceTasks, {} as ReturnType<typeof reduceTasks>);
  expect(s.old?.status).toBe('done');
  expect(s.in0).toBeUndefined();
  expect(s[`in${FINISHED_CAP - 1}`]).toMatchObject({ inner: true, kind: 'agent', parent: 'w' });
  expect(reduceTasks({}, { kind: 'replay', events: evs as never, ts: 0 } as never)).toEqual(s);
});
test('taskKind', () => {
  expect([taskKind('local_agent'), taskKind('remote_agent'), taskKind('local_bash'), taskKind('monitor_mcp'), taskKind('local_workflow'), taskKind('', 'toolu_A'), taskKind('')])
    .toEqual(['agent', 'agent', 'shell', 'shell', 'workflow', 'agent', 'other']);
});
test('group and workflow are kept from the first start: a resume keeps the group of its launch; replay equals the fold', () => {
  const evs = [
    T(1, { id: 'a', phase: 'started', desc: 'a', type: 'local_agent', call: 'toolu_A', group: 'msg_1' }),
    T(2, { id: 'a', phase: 'done' }),
    T(3, { id: 'a', phase: 'started', desc: 'a', type: 'local_agent', call: 'toolu_Send', group: 'msg_9' }),
    T(4, { id: 'w', phase: 'started', desc: 'review', type: 'local_workflow', workflow: 'spec' }),
  ];
  const s = evs.reduce(reduceTasks, {} as ReturnType<typeof reduceTasks>);
  expect(s.a).toMatchObject({ group: 'msg_1', status: 'running' });
  expect(s.w).toMatchObject({ kind: 'workflow', workflow: 'spec' });
  expect(reduceTasks({}, { kind: 'replay', events: evs as never, ts: 0 } as never)).toEqual(s);
  expect(reduceTasks({}, T(1, { id: 'b', phase: 'started', desc: 'b', type: 'local_agent' })).b).not.toHaveProperty('group');
});

test('task-stop and task-background parse strictly', () => {
  expect(parseClientMessage('{"type":"task-stop","id":"b4k2x9"}')).toEqual({ type: 'task-stop', id: 'b4k2x9' });
  expect(parseClientMessage('{"type":"task-stop","id":"b4k2x9","x":1}')).toEqual({ type: 'task-stop', id: 'b4k2x9' });
  expect(parseClientMessage('{"type":"task-background","toolUseId":"toolu_01AbC"}')).toEqual({ type: 'task-background', toolUseId: 'toolu_01AbC' });
  for (const bad of ['{"type":"task-stop"}', '{"type":"task-stop","id":7}', '{"type":"task-stop","id":"../x"}', '{"type":"task-stop","id":""}',
    '{"type":"task-background"}', '{"type":"task-background","toolUseId":"a/b"}', '{"type":"task-background","id":"x"}']) {
    expect(parseClientMessage(bad)).toHaveProperty('error');
  }
});

test('bg: the CLI\'s is_backgrounded is kept from the start and moved by an update; an update with only bg changes nothing else', () => {
  let s = reduceTasks({}, T(1, { id: 'a', phase: 'started', desc: 'a', type: 'local_bash', bg: false }));
  expect(s.a?.bg).toBe(false);
  s = reduceTasks(s, T(2, { id: 'a', phase: 'updated', bg: true }));
  expect(s.a).toMatchObject({ bg: true, desc: 'a' });
  expect(reduceTasks({}, T(1, { id: 'b', phase: 'started', desc: 'b' })).b).not.toHaveProperty('bg');
  expect(reduceTasks({}, T(1, { id: 'w', phase: 'started', desc: 'w', ambient: true })).w?.ambient).toBe(true);
});

test('a stored model comment\'s camera (the 3D viewer removed in issue 470) is dropped; the comment stays', () => {
  const parsed = parseMedia(mediaAnchor({ camera: { position: [1, 2, 3], target: [0, 0, 0], fov: 45 } })) as { items: { anchor: MediaAnchor }[] };
  expect('camera' in parsed.items[0]!.anchor).toBe(false);
});

test('accepts shell-run and shell-stop', () => {
  expect(parseClientMessage('{"type":"shell-run","id":"r1","cmd":"git status"}')).toEqual({ type: 'shell-run', id: 'r1', cmd: 'git status' });
  expect(parseClientMessage('{"type":"shell-stop","id":"r1"}')).toEqual({ type: 'shell-stop', id: 'r1' });
});
test('shell-run refuses a non-string, empty or oversized command and a bad id', () => {
  const run = (o: Record<string, unknown>) => parseClientMessage(JSON.stringify({ type: 'shell-run', id: 'r1', cmd: 'ls', ...o }));
  expect(run({ cmd: 5 })).toHaveProperty('error');
  expect(run({ cmd: null })).toHaveProperty('error');
  expect(run({ cmd: ['ls'] })).toHaveProperty('error');
  expect(run({ cmd: '  \n ' })).toHaveProperty('error');
  expect(run({ cmd: 'x'.repeat(SHELL_CMD_MAX) })).toMatchObject({ cmd: 'x'.repeat(SHELL_CMD_MAX) });
  expect(run({ cmd: 'x'.repeat(SHELL_CMD_MAX + 1) })).toHaveProperty('error');
  expect(run({ cmd: 'é'.repeat(SHELL_CMD_MAX / 2 + 1) })).toHaveProperty('error'); // the cap is bytes
  expect(run({ id: 7 })).toHaveProperty('error');
  expect(run({ id: '../x' })).toHaveProperty('error');
  expect(parseClientMessage('{"type":"shell-stop","id":5}')).toHaveProperty('error');
  expect(parseClientMessage('{"type":"shell-stop"}')).toHaveProperty('error');
});

const voice = { id: H, ms: 3200, wave: Array.from({ length: 48 }, (_, i) => i % 32) };
const vsend = (over: Record<string, unknown> = {}) => JSON.stringify({ type: 'send', id: 'u1', text: '', voice, lang: 'ru', ...over });
test('a voice send is only the voice, in a language', () => {
  expect(parseClientMessage(vsend({ voice: { ...voice, junk: 1 } }))).toStrictEqual({ type: 'send', id: 'u1', text: '', voice, lang: 'ru' });
  expect(parseClientMessage(vsend({ text: 'hi' }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ images: [] }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ commentIds: ['c1'] }))).toStrictEqual({ type: 'send', id: 'u1', text: '', commentIds: ['c1'], voice, lang: 'ru' });
  expect(parseClientMessage(vsend({ commentIds: [] }))).toHaveProperty('error');
  // pending comments ride along with their batch text and images
  expect(parseClientMessage(vsend({ text: 'batch', commentIds: ['c1'], images: [] }))).toMatchObject({ text: 'batch', commentIds: ['c1'], images: [] });
  // forced like a typed one: the agent's turn is interrupted once the transcript is in
  expect(parseClientMessage(vsend({ force: true }))).toStrictEqual({ type: 'send', id: 'u1', text: '', force: true, voice, lang: 'ru' });
  expect(parseClientMessage(vsend({ force: 'yes' }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ lang: undefined }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ lang: 'Russian' }))).toHaveProperty('error');
  // a lang without a voice means nothing: refused, not dropped
  expect(parseClientMessage('{"type":"send","id":"u1","text":"hi","lang":"ru"}')).toHaveProperty('error');
});
test('a voice send may ask for language detection with detect: true', () => {
  expect(parseClientMessage(vsend({ detect: true }))).toStrictEqual({ type: 'send', id: 'u1', text: '', voice, lang: 'ru', detect: true });
  expect(parseClientMessage(vsend({ detect: true, commentIds: ['c1'] }))).toMatchObject({ detect: true, commentIds: ['c1'] });
  // an old client sends none: pinned, and the parsed message has no detect
  expect(parseClientMessage(vsend())).not.toHaveProperty('detect');
  expect(parseClientMessage(vsend({ detect: false }))).toStrictEqual({ type: 'send', id: 'u1', text: '', voice, lang: 'ru' });
  for (const bad of ['yes', 1, 0, null, 'true', {}]) expect(parseClientMessage(vsend({ detect: bad })), String(bad)).toHaveProperty('error');
  // a detect without a voice means nothing: refused, not dropped
  expect(parseClientMessage('{"type":"send","id":"u1","text":"hi","detect":true}')).toHaveProperty('error');
});
test('a voice has a 64-hex id, a length up to 602 s and 48 bars of 0..31', () => {
  expect(parseClientMessage(vsend({ voice: { ...voice, id: 'x' } }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ voice: { ...voice, ms: 0 } }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ voice: { ...voice, ms: 602_001 } }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ voice: { ...voice, ms: 1.5 } }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ voice: { ...voice, wave: voice.wave.slice(1) } }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ voice: { ...voice, wave: [...voice.wave.slice(1), 32] } }))).toHaveProperty('error');
  expect(parseClientMessage(vsend({ voice: { ...voice, ms: 602_000 } }))).toMatchObject({ voice: { ms: 602_000 } });
});
test('a comment carries up to 10 clips with their texts; with clips its own text may be empty', () => {
  const clip = { ...voice, text: 'said' };
  const c = comment({ text: '', voice: [clip] });
  expect(parseClientMessage(comments({ ...c, voice: [{ ...clip, junk: 1 }] }))).toStrictEqual({ type: 'comments', sessionId: null, items: [c] });
  expect(parseClientMessage(comments(comment({ voice: Array(10).fill(clip) })))).not.toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ voice: Array(11).fill(clip) })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ voice: [{ ...voice }] })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ voice: [{ ...clip, text: 'x'.repeat(20_001) }] })))).toHaveProperty('error');
  expect(parseClientMessage(comments(comment({ text: '', voice: [] })))).toHaveProperty('error');
});

test('comment-op: an add may carry before and restore; anything else in them is refused, unknown keys are dropped', () => {
  const op = (o: Record<string, unknown>) => JSON.stringify({ type: 'comment-op', opId: 'o1', sessionId: null, ops: [o] });
  const c = comment();
  expect(parseClientMessage(op({ op: 'add', comment: c, before: 'c0', restore: true, x: 1 })))
    .toEqual({ type: 'comment-op', opId: 'o1', sessionId: null, ops: [{ op: 'add', comment: c, before: 'c0', restore: true }] });
  expect(parseClientMessage(op({ op: 'add', comment: c }))).toEqual({ type: 'comment-op', opId: 'o1', sessionId: null, ops: [{ op: 'add', comment: c }] });
  expect(parseClientMessage(op({ op: 'add', comment: c, before: 3 }))).toHaveProperty('error');
  expect(parseClientMessage(op({ op: 'add', comment: c, restore: false }))).toHaveProperty('error');
  expect(parseClientMessage(op({ op: 'edit', comment: c, before: 'c0' }))).toEqual({ type: 'comment-op', opId: 'o1', sessionId: null, ops: [{ op: 'edit', comment: c }] });
});

test('agentOf reads the id agentPath writes; a path with no agent id has none', () => {
  for (const tail of ['', '/', '/ws', '/deep/link']) expect(agentOf(`${agentPath('codex-m2x7aa')}${tail}`), tail).toBe('codex-m2x7aa');
  for (const p of ['/', '/a/', '/a/claude-K3F7QZ/', '/a/claude-k3f7qz0/', '/ab/claude-k3f7qz/', '/x/a/claude-k3f7qz/']) expect(agentOf(p), p).toBeNull();
});

test('issue 174: a draft parses with its images and a null session; unknown keys are dropped', () => {
  const img = { id: 'a'.repeat(64), mediaType: 'image/png' };
  expect(parseClientMessage(JSON.stringify({ type: 'draft', id: 'd1', sessionId: null, text: 'hi', images: [{ ...img, label: 'x' }], x: 1 })))
    .toEqual({ type: 'draft', id: 'd1', sessionId: null, text: 'hi', images: [img] });
  expect(parseClientMessage(JSON.stringify({ type: 'draft', id: 'd1', sessionId: 's1', text: '' }))).toEqual({ type: 'draft', id: 'd1', sessionId: 's1', text: '' });
});

test('issue 174: an oversized or malformed draft is refused', () => {
  const d = (o: Record<string, unknown>) => parseClientMessage(JSON.stringify({ type: 'draft', id: 'd1', sessionId: null, text: '', ...o }));
  expect(d({ text: 'x'.repeat(DRAFT_MAX + 1) })).toHaveProperty('error');
  expect(d({ text: 'x'.repeat(DRAFT_MAX) })).not.toHaveProperty('error');
  expect(d({ id: '' })).toHaveProperty('error');
  expect(d({ sessionId: 3 })).toHaveProperty('error');
  expect(d({ text: 3 })).toHaveProperty('error');
  expect(d({ images: [{ id: 'nope', mediaType: 'image/png' }] })).toHaveProperty('error');
  expect(d({ images: [{ id: 'a'.repeat(64), mediaType: 'text/html' }] })).toHaveProperty('error');
});

test('issue 174: looking parses with a boolean on, anything else is refused', () => {
  expect(parseClientMessage(JSON.stringify({ type: 'looking', on: true, x: 1 }))).toEqual({ type: 'looking', on: true });
  expect(parseClientMessage(JSON.stringify({ type: 'looking', on: false }))).toEqual({ type: 'looking', on: false });
  expect(parseClientMessage(JSON.stringify({ type: 'looking' }))).toHaveProperty('error');
  expect(parseClientMessage(JSON.stringify({ type: 'looking', on: 1 }))).toHaveProperty('error');
});
