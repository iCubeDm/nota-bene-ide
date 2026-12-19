// The window's comments, as the desktop keeps them: the server holds the set of the session (the `comments` event, on
// connect and after every change). A change made here is queued as an op (protocol 19: `comment-op`, answered by the
// set's `ack`, `comment-ack` or `comment-refused`) and shown at once, folded over the server's set; the queue is on disk,
// so a change made offline outlives the app. A send with `commentIds` makes the server mark them sent. The batch text is the desktop's (web/src/plugins/comments/compose.ts).
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:nb_protocol/nb_protocol.dart';

import '../chat/agent_connection.dart' show uuidV4;
import '../chat/feed.dart' show Feed;
import '../chat/window_state.dart';
import '../media/shapes.dart';
import 'chat_anchor.dart';
import 'queue.dart';
import 'strings.g.dart';

class Comments extends ChangeNotifier {
  Comments(
    this._send,
    this._session, {
    DateTime Function()? now,
    CommentQueue? queue,
  }) : _now = now ?? DateTime.now,
       _queue = queue ?? CommentQueue.memory() {
    // what the disk kept from an earlier run shows, and goes once the window is there
    _queue.ready.then((_) {
      notifyListeners();
      flush();
    });
  }

  final bool Function(ClientMessage) _send;
  final String? Function() _session;

  final DateTime Function() _now;
  final CommentQueue _queue;

  List<Comment> _server = const [];

  /// The socket said hello: before it nothing goes out.
  bool _hello = false;

  /// The queued ops sent on this socket: each goes once, and again on the next one.
  final _wired = <String>{};

  final _elsewhere = StreamController<void>.broadcast();

  /// A change made here was refused because the window changed or deleted the comment first.
  Stream<void> get changedElsewhere => _elsewhere.stream;

  /// The server's set with the queued changes of this session on top. An op made before the session had an id (null) is
  /// this one's: the server applies it here.
  List<Comment> get all {
    final now = _session();
    var items = _server;
    for (final q in _queue.ops) {
      if (q.sessionId != null && q.sessionId != now) continue;
      for (final o in q.ops) {
        items = _fold(items, o);
      }
    }
    return items;
  }

  static List<Comment> _fold(List<Comment> items, CommentOp o) => switch (o) {
    CommentOpRemove(:final id) => [
      for (final c in items)
        if (c.id != id) c,
    ],
    CommentOpAdd(:final comment, :final before)
        when !items.any((c) => c.id == comment.id) =>
      () {
        final at = before == null
            ? -1
            : items.indexWhere((c) => c.id == before);
        return [...items]..insert(at < 0 ? items.length : at, comment);
      }(),
    CommentOpEdit(:final comment) => [
      for (final c in items)
        c.id == comment.id && c.status != CommentStatus.sent ? comment : c,
    ],
    _ => items,
  };

  /// Every pending comment, held ones too: what the pane lists. What there is to send is [sendable].
  List<Comment> get pending => [
    for (final c in all)
      if (c.status == CommentStatus.pending) c,
  ];

  /// The one count of "comments to send" (strip, tab badge, pane header): [sendable]'s.
  int get toSend => sendable.length;

  /// sent with a message the server has not answered yet
  final _sending = <String>{};

  /// The ids a recording not yet in the window carries (the voice outbox's, kept on disk): not offered again.
  Set<String> Function() held = () => const {};

  /// Tells the listeners that [held] changed.
  void refresh() => notifyListeners();

  /// What the phone sends with a message: the pending text and media comments, their images with them. A page
  /// comment or one on an edit's timeline, made on the desktop, stays pending for it (the phone cannot write their batch
  /// lines).
  List<Comment> get sendable {
    final away = held();
    return [
      for (final c in pendingOf(null))
        if (!_sending.contains(c.id) && !away.contains(c.id)) c,
    ];
  }

  /// The pending comments the phone can send, of [ids] (all when null), whoever holds them.
  List<Comment> pendingOf(Iterable<String>? ids) {
    final want = ids?.toSet();
    return [
      for (final c in pending)
        if ((want == null || want.contains(c.id)) &&
            switch (c.anchor) {
              TextAnchor() => true,
              MediaAnchor() => true,
              PageAnchor() => true,
              CutAnchor() || AttachmentAnchor() || AnchorUnknown() => false,
            })
          c,
    ];
  }

  /// [id] went out with a message the server has not answered yet.
  bool isSending(String id) => _sending.contains(id);

  /// [ids] left with a message: not offered again until the server's next set (or a refusal of that message).
  void sending(Set<String> ids) {
    _sending.addAll(ids);
    notifyListeners();
  }

  void unsending(Set<String> ids) {
    _sending.removeAll(ids);
    notifyListeners();
  }

  /// The media comments on [path] (this window's checkout).
  List<Comment> mediaFor(String path) => [
    for (final c in all)
      if (c.anchor case MediaAnchor(
        source: FileSource(path: final p, ref: null),
      ) when p == path)
        c,
  ];

  List<Comment> forFile(String path) => [
    for (final c in all)
      if (c.anchor case TextAnchor(
        source: AnchorSourceFile(path: final p),
      ) when p == path)
        c,
  ];

  /// The comments on the HTML page [path] (issue 754): its places, the desktop's text comments on it (its rendered
  /// text), and the pictures marked on it.
  List<Comment> forPage(String path) => [
    for (final c in all)
      if (switch (c.anchor) {
        PageAnchor(:final source) => source.path == path && source.ref == null,
        TextAnchor(source: AnchorSourceFile(path: final p, ref: null)) =>
          p == path,
        MediaAnchor(page: MediaPage(:final source)) => source.path == path,
        TextAnchor() ||
        MediaAnchor() ||
        CutAnchor() ||
        AttachmentAnchor() ||
        AnchorUnknown() => false,
      })
        c,
  ];

  /// The batch the agent gets for [items] (after [general]), as the desktop writes it, with the images that go along:
  /// one place for the typed send, the comments pane's Send and a recording that carries comments. A media comment is
  /// "changed" only when the current version of its file is known in [w] (it was opened here) and differs from the
  /// drawn one.
  ({String text, List<ImageRef> images}) compose(
    WindowState w,
    String general,
    List<Comment> items,
    String lang, {
    List<ImageRef> own = const [],
  }) {
    final versions = w.fileVersions;
    return composeSend(
      general,
      items,
      w.feed,
      lang,
      own: own,
      staleOf: (c) => switch (c.anchor) {
        MediaAnchor(:final source, :final version?) when source.ref == null =>
          versions[source.path] != null && versions[source.path] != version,
        _ => false,
      },
    );
  }

  /// What a recording carries when it leaves, composed then and not at record time: only the [ids] still pending
  /// (the desktop may have sent or deleted some meanwhile), their batch and images.
  ({String text, List<ImageRef> images, List<String> ids}) composeFor(
    WindowState w,
    List<String> ids,
    String lang,
  ) {
    final items = pendingOf(ids);
    if (items.isEmpty) return (text: '', images: const [], ids: const []);
    final b = compose(w, '', items, lang);
    return (text: b.text, images: b.images, ids: [for (final c in items) c.id]);
  }

  /// The socket is gone: nothing goes until the next one's hello, and what went on this one goes again then.
  void closed() {
    _hello = false;
    _wired.clear();
  }

  /// A new socket said hello, after its replay and set (issue 494): the queue goes now.
  void hello() {
    _hello = true;
    _wired.clear();
    flush();
  }

  /// The server's set; [ack]: the ops it applied, off the queue now.
  void apply(List<Comment> items, {List<String>? ack}) {
    _server = List.unmodifiable(items);
    _sending.clear();
    if (ack != null) _drop(ack.toSet());
    notifyListeners();
    flush();
  }

  /// The window applied op [opId] to another session than the one shown.
  void acked(String opId) {
    _drop({opId});
    notifyListeners();
  }

  /// The window refused op [opId]: gone or sent, it is dropped (the comment changed elsewhere), and so is one it cannot
  /// parse (invalid, issue 494: it would be refused forever); failed (the window could not store it), it stays queued
  /// and goes on the next socket, not at once, which would be refused again.
  void refused(String opId, CommentRefusal reason) {
    if (reason == CommentRefusal.failed) return;
    _drop({opId});
    notifyListeners();
    _elsewhere.add(null);
  }

  void _drop(Set<String> opIds) {
    final n = _queue.ops.length;
    _queue.ops.removeWhere((o) => opIds.contains(o.opId));
    _wired.removeAll(opIds);
    if (_queue.ops.length != n) _queue.save();
  }

  /// Sends what the window has not had: the queued ops not on this socket yet, in order (the socket keeps it, and an op
  /// applied twice changes nothing, so a message sent after them finds them applied); nothing goes before the hello or
  /// while the tab is not open.
  void flush() {
    if (!_hello || _queue.ops.isEmpty) return;
    for (final q in _queue.ops) {
      if (_wired.contains(q.opId)) continue;
      if (!_send(q)) break;
      _wired.add(q.opId);
    }
  }

  void _change(CommentOp op) {
    _queue.ops.add(
      ClientMessageCommentOp(opId: uuidV4(), sessionId: _session(), ops: [op]),
    );
    _queue.save();
    notifyListeners();
    flush();
  }

  /// [id]: a media comment's, chosen before its files were written to `/marks/<id>`. [images] with [genImages]: the
  /// generated frame first, as the desktop keeps them.
  Comment add(
    Anchor anchor,
    String text,
    QuickLabelId? label, {
    String? id,
    List<String>? images,
    int? genImages,
    List<VoiceClip>? voice,
  }) {
    final c = Comment(
      id: id ?? uuidV4(),
      anchor: anchor,
      text: text,
      label: label,
      status: CommentStatus.pending,
      createdAt: _now().millisecondsSinceEpoch,
      images: images,
      genImages: genImages,
      voice: voice == null || voice.isEmpty ? null : voice,
    );
    _change(CommentOpAdd(comment: c));
    return c;
  }

  Comment _with(
    Comment c,
    String text,
    QuickLabelId? label,
    List<VoiceClip>? voice,
    List<String>? pasted,
  ) => Comment(
    id: c.id,
    anchor: c.anchor,
    text: text,
    label: label,
    status: c.status,
    createdAt: c.createdAt,
    sentIn: c.sentIn,
    // the generated frame stays first; the pasted images are what the sheet gives back
    images: pasted == null
        ? c.images
        : _orNone([...?c.images?.take(generatedImages(c)), ...pasted]),
    genImages: c.genImages,
    voice: voice == null || voice.isEmpty ? null : voice,
  );

  /// [voice] replaces the clips of the comment, [images] its pasted images: the sheet gives back all it has.
  void edit(
    String id,
    String text,
    QuickLabelId? label, {
    List<VoiceClip>? voice,
    List<String>? images,
  }) {
    final c = all.where((c) => c.id == id).firstOrNull;
    if (c == null) return;
    _change(CommentOpEdit(comment: _with(c, text, label, voice, images)));
  }

  /// [c] back where it was in [all] (index [at]), as the Undo of a deletion: with its text, images and state. The
  /// window takes it back even though it was deleted (`restore`).
  void restore(Comment c, int at) {
    // one that went out meanwhile would be sent twice
    if (_sending.contains(c.id)) return;
    final now = all;
    if (now.any((x) => x.id == c.id)) return;
    final i = at.clamp(0, now.length);
    _change(
      CommentOpAdd(
        comment: c,
        before: i < now.length ? now[i].id : null,
        restore: true,
      ),
    );
  }

  void remove(String id) => _change(CommentOpRemove(id: id));
}

List<String>? _orNone(List<String> l) => l.isEmpty ? null : l;

String _file(String path, String? ref) => ref == null ? path : '$path @ $ref';

/// Where a comment's fragment lives, as the desktop's `whereOf` names it: a file as its path (`path @ ref` from another
/// branch), a media mark with its time and size; a chat fragment as the desktop's plain name for it (my message, reply, or chat for one the feed no longer holds).
/// A mark on an attached image is named by its image's place among [own], the composer's images, as on the desktop's
/// card: nowhere once the image has left them.
String whereOf(
  Comment c,
  Feed feed,
  String lang, {
  List<String> own = const [],
}) => switch (c.anchor) {
  MediaAnchor(:final source, :final time, :final width, :final height) =>
    '${_file(source.path, source.ref)}${time != null ? ' @ ${mediaTime(time.toDouble())}' : ''} · ${jsNum(width)}×${jsNum(height)}',
  TextAnchor(source: AnchorSourceFile(:final path, :final ref)) => _file(
    path,
    ref,
  ),
  TextAnchor(source: AnchorSourceMessage(:final id, :final agent)) =>
    whereOfChat(id, feed, lang, agent: agent),
  PageAnchor(:final source) => _file(source.path, source.ref),
  CutAnchor(:final source, :final time) => batchTemplate(
    BatchKey.srcCut,
    lang,
    [_file(source.path, source.ref), mediaTime(time.toDouble())],
  ),
  AttachmentAnchor(:final image, :final width, :final height) =>
    own.contains(image)
        ? batchTemplate(BatchKey.srcAttachment, lang, [
            own.indexOf(image) + 1,
            jsNum(width),
            jsNum(height),
          ])
        : '',
  TextAnchor(source: AnchorSourceUnknown()) ||
  AnchorUnknown() => batchString(BatchKey.srcChat, lang),
};

/// A photo by its extension, as the edit's format reads it (shared/src/cutCheck.ts, IMAGE).
final _photo = RegExp(
  r'\.(png|jpe?g|webp|avif|bmp|gif|svg)$',
  caseSensitive: false,
);

/// What a comment is on, for the strip and the sheet: the quoted text, a media file's name with the paused time, the
/// clip of an edit with its track and the moment in its source (as the desktop's cutQuote, in [lang]), or the number
/// of shapes on an attached image (as the desktop's anchorLine).
String quoteOf(Comment c, [String lang = 'en']) => switch (c.anchor) {
  TextAnchor(:final quote) => quote,
  MediaAnchor(:final source, :final time) =>
    '${source.path.split('/').last}${time != null ? ' @ ${mediaTime(time.toDouble())}' : ''}',
  PageAnchor() => pageQuote(c.anchor as PageAnchor, lang),
  CutAnchor(clip: null) => batchString(BatchKey.cutMomentQ, lang),
  CutAnchor(clip: final CutAnchorClip k) => () {
    final track = k.trackName != null ? '${k.trackName} (${k.track})' : k.track;
    return _photo.hasMatch(k.src)
        ? batchTemplate(BatchKey.cutClipPhotoQ, lang, [k.id, track, k.src])
        : batchTemplate(BatchKey.cutClipQ, lang, [
            k.id,
            track,
            k.src,
            mediaTime(k.srcTime.toDouble()),
          ]);
  }(),
  AttachmentAnchor(:final shapes) => webCount(
    CountKey.markShapes,
    lang,
    shapes.length,
  ),
  AnchorUnknown() => '',
};

/// The page and the picture's place on it, as the desktop's batchQuote writes it for a marked page picture (issue 754).
String onPageLine(MediaPage p, String lang) =>
    batchTemplate(BatchKey.onPage, lang, [p.source.path, p.trail.join(' › ')]);

String _area(PageAnchorBox b, String lang) => batchTemplate(
  BatchKey.pageArea,
  lang,
  [jsNum(b.x), jsNum(b.y), jsNum(b.w), jsNum(b.h)],
);

/// What a page comment's card shows: the element itself, or the diagram and the area's size (quote.ts, pageQuote).
String pageQuote(PageAnchor a, String lang) {
  final self = a.trail.isEmpty ? '' : a.trail.last;
  final box = a.box;
  return box == null ? self : '$self · ${_area(box, lang)}';
}

/// The quoted lines the agent gets for a page comment (quote.ts, pageLines): where it is in the page, the area and what
/// it covers, and the element's path.
List<String> pageLines(PageAnchor a, String lang) => [
  a.trail.join(' › '),
  if (a.box case final b?) _area(b, lang),
  if (a.near case final n? when n.isNotEmpty)
    batchTemplate(BatchKey.pageNear, lang, [n.join(', ')]),
  batchTemplate(BatchKey.pageElement, lang, [a.selector]),
];

/// `👍 Looks good` in [lang], or '' without a quick label.
String labelLine(QuickLabelId? id, String lang) {
  final l = quickLabels.where((l) => l.id == id).firstOrNull;
  return l == null ? '' : '${l.emoji} ${l.textIn(lang)}';
}

/// How many leading images of a comment the app generated (`generatedImages`): a media one's frame (2 in old comments,
/// the frame and its layer), an attached image with its marks; the rest were pasted.
int generatedImages(Comment c) => switch (c.anchor) {
  MediaAnchor() => (c.genImages ?? 2).toInt(),
  AttachmentAnchor() => (c.genImages ?? 1).toInt(),
  TextAnchor() || PageAnchor() || CutAnchor() || AnchorUnknown() => 0,
};

/// The text sent to the agent and the images that go with it (compose.ts and send.ts's `sendNow`): [general], then the
/// numbered comments. The images are numbered across the message, each comment's own in turn (a media comment's frame,
/// then its pasted ones), and labelled as the desktop labels them; their type is the server's to know (it reads its own
/// store), so png stands in. [own] are the composer's images: they go first, labelled by position as `imgLabel`, and
/// the comments' numbering goes on after them. The phone does not combine the frames of comments on one frame into one
/// picture: each sends its own, the desktop's fallback.
({String text, List<ImageRef> images}) composeSend(
  String general,
  List<Comment> items,
  Feed feed,
  String lang, {
  bool Function(Comment)? staleOf,
  List<ImageRef> own = const [],
}) {
  final images = [
    for (final (k, im) in own.indexed)
      ImageRef(
        id: im.id,
        mediaType: im.mediaType,
        label: batchTemplate(BatchKey.imgLabel, lang, [k + 1]),
      ),
  ];
  if (items.isEmpty) return (text: general, images: images);
  final blocks = [
    for (final (i, c) in items.indexed)
      () {
        final all = c.images ?? const <String>[], gen = generatedImages(c);
        final refs = [
          for (final id in [...all.take(gen < 1 ? gen : 1), ...all.skip(gen)])
            () {
              images.add(
                ImageRef(
                  id: id,
                  mediaType: ImageType.image_png,
                  label: batchTemplate(BatchKey.imgLabelC, lang, [
                    images.length + 1,
                    i + 1,
                  ]),
                ),
              );
              return images.length;
            }(),
        ];
        final a = c.anchor;
        final quote = switch (a) {
          MediaAnchor(
            :final shapes,
            :final width,
            :final height,
            :final page,
          ) =>
            [
              if (page != null) onPageLine(page, lang),
              for (final s in shapes)
                describeShape(s, width.toInt(), height.toInt()),
            ].map((l) => '> $l').join('\n'),
          PageAnchor() => pageLines(a, lang).map((l) => '> $l').join('\n'),
          TextAnchor(:final quote) =>
            quote.split('\n').map((l) => '> $l').join('\n'),
          // never in a send from the phone ([Comments.pendingOf])
          CutAnchor() || AttachmentAnchor() || AnchorUnknown() => '',
        };
        var tail = '';
        if (a is MediaAnchor) {
          final sfx = a.scale != null
              ? batchTemplate(BatchKey.scaledSfx, lang, [jsNum(a.scale!)])
              : '';
          final dir = '.nota-bene/marks/${c.id}';
          if (refs.isNotEmpty) {
            tail +=
                '\n${batchTemplate(BatchKey.imgRefMedia, lang, [refs.first])}${refs.skip(1).map((k) => ', $k').join()}';
          }
          // a drawing with polygons has a mask beside its frame (issue 447)
          final masked = a.shapes.any((s) => s is MediaShapePolygon);
          final mask = masked ? ', $dir/mask.png$sfx' : '';
          tail +=
              '\n${batchTemplate(BatchKey.filesLine, lang, ['$dir/frame.jpg$sfx, $dir/layer.png$sfx$mask'])}';
          if (masked) tail += '\n${batchString(BatchKey.maskLine, lang)}';
          if (staleOf?.call(c) ?? false) {
            tail += '\n${batchString(BatchKey.markStale, lang)}';
          }
        } else if (refs.isNotEmpty) {
          tail = '\n${batchTemplate(BatchKey.imgRef, lang, [refs.join(', ')])}';
        }
        // the recordings' transcripts follow what was typed, each on a line of its own (a transcript's breaks are
        // spaces); the first of the lot is on the arrow line (compose.ts)
        final clips = [
          for (final v in c.voice ?? const <VoiceClip>[])
            v.text.replaceAll(RegExp(r'\s+'), ' ').trim(),
        ];
        final lines = [
          [
            labelLine(c.label, lang),
            c.text.trim(),
          ].where((s) => s.isNotEmpty).join(' '),
          ...clips,
        ].where((s) => s.isNotEmpty).toList();
        final more = lines.skip(1).map((l) => '\n   $l').join();
        final instr = quickLabels
            .where((l) => l.id == c.label)
            .firstOrNull
            ?.instruction;
        // no words at all (images alone, issue 497): the first line of the tail takes the arrow (compose.ts)
        final body = lines.isEmpty
            ? tail.replaceFirst('\n', '')
            : '${lines.first}$more${instr != null ? '\n   $instr' : ''}$tail';
        // no quote (a comment on the whole picture, issue 494): no line for it
        return '${i + 1}. [${whereOf(c, feed, lang)}]\n${quote.isEmpty ? '' : '$quote\n'}→ $body';
      }(),
  ];
  return (
    text:
        '${general.isNotEmpty ? '$general\n\n' : ''}${batchString(BatchKey.batchHead, lang)}\n\n${blocks.join('\n\n')}',
    images: images,
  );
}

/// The batch text alone.
String composeBatch(
  String general,
  List<Comment> items,
  String lang, [
  Feed? feed,
]) => composeSend(general, items, feed ?? Feed(), lang).text;
