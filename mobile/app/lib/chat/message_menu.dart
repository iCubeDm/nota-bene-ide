// The menu of a long-pressed message: a scrim that leaves the message lit in its place, and a sheet at the bottom with
// a row of the quick labels (the web's floating bar: the first five, the rest behind "⌄") and the actions. A copy of
// the message is never drawn: a reply has no bubble, and a long one would be cut. An overlay, not a route; Android's
// back closes it first (the route under it is told not to pop meanwhile).
import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:nb_protocol/nb_protocol.dart';

import '../comments/anchor.dart';
import '../comments/chat_anchor.dart';
import '../comments/comment_strip.dart';
import '../comments/strings.g.dart';
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/motion.dart';
import '../ui/nb_icon.dart';
import 'feed.dart';
import 'window_tab.dart';

/// The labels the bar shows before "⌄", in the order of all of them. The paragraph bubble shows the same.
List<QuickLabel> get barLabels => [
  for (final l in quickLabels)
    if (l.bar) l,
];
const _chip = 44.0;
const _row = 48.0;
const _gap = 8.0;
const _lit = 4.0;
const _quoteCut = 200;

/// The comment quote of a whole message: cut in the sheet only, the anchor keeps the whole text.
String cutQuote(String s) =>
    s.length <= _quoteCut ? s : '${s.substring(0, _quoteCut)}…';

/// The draft's quote of a message: `> line` for each line, then an empty line.
String replyQuote(FeedItem item) =>
    '${const LineSplitter().convert(chatRaw(item)).map((l) => '> $l').join('\n')}\n\n';

/// Opens the menu of [item] shown at [itemRect] (global). Completes when it closes. A message with no anchor source
/// (still streaming, a tool, a plan) opens nothing.
Future<void> showMessageMenu(
  BuildContext context, {
  required WindowTab tab,
  required FeedItem item,
  required Rect itemRect,
  required VoidCallback onSelectText,
  required void Function(String quote) onReply,
}) {
  final source = chatSource(item);
  final overlay = Overlay.maybeOf(context, rootOverlay: true);
  if (source == null || overlay == null) return Future.value();
  final done = Completer<void>();
  final route = ModalRoute.of(context);
  final back = _Back();
  late final OverlayEntry entry;
  // set by the menu: a close the person asks for (a tap beside it, back, a pull down) slides it away first
  VoidCallback? dismiss;
  var closed = false;
  void close() {
    if (closed) return;
    closed = true;
    route?.unregisterPopEntry(back);
    entry.remove();
    done.complete();
  }

  back.close = () => (dismiss ?? close)();
  route?.registerPopEntry(back);
  // the menu belongs to its route: once another is pushed over it (a permission sheet), or this one or the message
  // is gone, the scrim must not stay. A frame follows each of those; look after it.
  void watch() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (closed) return;
      if (!context.mounted || (route != null && !route.isCurrent)) {
        close();
      } else {
        watch();
      }
    });
  }

  watch();
  HapticFeedback.selectionClick();
  entry = OverlayEntry(
    builder: (_) => _Menu(
      tab: tab,
      item: item,
      source: source,
      rect: itemRect,
      close: close,
      onDismiss: (d) => dismiss = d,
      comment: () async {
        close();
        if (!context.mounted) return;
        final text = chatText(item).text;
        await commentOn(
          context,
          tab,
          makeAnchor(source, text, 0, text.length),
          cutQuote(text),
        );
      },
      onSelectText: () {
        close();
        onSelectText();
      },
      onReply: (q) {
        close();
        onReply(q);
      },
    ),
  );
  overlay.insert(entry);
  return done.future;
}

class _Back extends PopEntry<Object?> {
  late final VoidCallback close;
  @override
  final ValueNotifier<bool> canPopNotifier = ValueNotifier(false);
  @override
  void onPopInvokedWithResult(bool didPop, Object? result) {
    // closing unregisters this entry, which the route is iterating over
    if (!didPop) scheduleMicrotask(close);
  }
}

class _Menu extends StatefulWidget {
  const _Menu({
    required this.tab,
    required this.item,
    required this.source,
    required this.rect,
    required this.close,
    required this.onDismiss,
    required this.comment,
    required this.onSelectText,
    required this.onReply,
  });

  final WindowTab tab;
  final FeedItem item;
  final AnchorSource source;
  final Rect rect;
  final VoidCallback close;

  /// Hands the slide-away close to the caller, for back.
  final void Function(VoidCallback dismiss) onDismiss;
  final VoidCallback comment;
  final VoidCallback onSelectText;
  final void Function(String quote) onReply;

  @override
  State<_Menu> createState() => _MenuState();
}

class _MenuState extends State<_Menu> with SingleTickerProviderStateMixin {
  bool _all = false;

  /// how much of the sheet is below the screen's edge: 1 hidden, 0 open
  late final _y = AnimationController.unbounded(vsync: this, value: 1)
    ..addListener(() => setState(() {}));
  final _sheet = GlobalKey();
  bool _leaving = false;

  double get _height => _sheet.currentContext?.size?.height ?? 1;

  @override
  void initState() {
    super.initState();
    widget.onDismiss(_dismiss);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !_leaving) settle(context, _y, 0);
    });
  }

  @override
  void dispose() {
    _y.dispose();
    super.dispose();
  }

  /// Slides the sheet back down, then closes.
  void _dismiss([double velocity = 0]) {
    if (_leaving) return;
    _leaving = true;
    settle(context, _y, 1, velocity: velocity).whenComplete(widget.close);
  }

  void _pull(DragUpdateDetails d) {
    if (_leaving) return;
    _y.stop();
    final was = _y.value;
    _y.value = math.max(0, was + d.delta.dy / _height);
    if ((was > .5) != (_y.value > .5)) HapticFeedback.selectionClick();
  }

  void _let(DragEndDetails d) {
    if (_leaving) return;
    final v = (d.primaryVelocity ?? 0) / _height;
    if (projected(_y.value, v) > .5) {
      _dismiss(v);
    } else {
      settle(context, _y, 0, velocity: v);
    }
  }

  void _label(QuickLabel l) {
    final text = chatText(widget.item).text;
    widget.tab.comments.add(
      makeAnchor(widget.source, text, 0, text.length),
      '',
      l.id,
    );
    widget.close();
  }

  Widget _labels(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    Widget chip(QuickLabel l) => Tooltip(
      message: l.textIn(lang),
      child: InkResponse(
        onTap: () => _label(l),
        radius: _chip / 2,
        child: SizedBox.square(
          dimension: _chip,
          child: Center(
            child: Text(l.emoji, style: const TextStyle(fontSize: 24)),
          ),
        ),
      ),
    );
    final shown = _all ? quickLabels : barLabels;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: _gap),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Wrap(
              key: const ValueKey('labels'),
              children: [for (final l in shown) chip(l)],
            ),
          ),
          IconButton(
            key: const ValueKey('labels-more'),
            tooltip: t.labelsAll,
            visualDensity: VisualDensity.compact,
            constraints: const BoxConstraints.tightFor(
              width: _chip,
              height: _chip,
            ),
            padding: EdgeInsets.zero,
            color: c.mutedFg,
            icon: Icon(_all ? Icons.expand_less : Icons.expand_more),
            onPressed: () => setState(() => _all = !_all),
          ),
        ],
      ),
    );
  }

  Widget _menu(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    Widget entry(Widget icon, String label, VoidCallback onTap) => InkWell(
      onTap: onTap,
      child: SizedBox(
        height: _row,
        child: Row(
          children: [
            const SizedBox(width: 20),
            IconTheme.merge(
              data: IconThemeData(color: c.mutedFg, size: 20),
              child: icon,
            ),
            const SizedBox(width: 16),
            Expanded(
              child: Text(label, style: TextStyle(color: c.foreground)),
            ),
          ],
        ),
      ),
    );
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        entry(const NbIcon(NbGlyph.comments), t.menuComment, widget.comment),
        // a reply is commented by paragraph: no selecting inside it
        if (widget.item is! AssistantItem)
          entry(
            const Icon(Icons.text_fields),
            t.menuSelectText,
            widget.onSelectText,
          ),
        entry(const NbIcon(NbGlyph.copy), t.menuCopy, () {
          Clipboard.setData(ClipboardData(text: chatRaw(widget.item)));
          widget.close();
        }),
        entry(
          const Icon(Icons.reply),
          t.menuReply,
          () => widget.onReply(replyQuote(widget.item)),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final mq = MediaQuery.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final width = mq.size.width;
    // the sheet's height: the labels' row (or the wrapped rows of all of them) and the actions
    final perRow = math.max(1, ((width - 2 * _gap - _chip) / _chip).floor());
    final rows = _all ? (quickLabels.length / perRow).ceil() : 1;
    final actions = widget.item is UserItem ? 4 : 3;
    final sheetTop =
        mq.size.height -
        mq.padding.bottom -
        2 * _gap -
        rows * _chip -
        1 -
        actions * _row;
    final screen = Rect.fromLTRB(0, mq.padding.top, width, sheetTop);
    final lit = widget.rect.inflate(_lit).intersect(screen);
    final hidden = lit.height < _row;
    return Material(
      type: MaterialType.transparency,
      child: Stack(
        children: [
          Positioned.fill(
            child: GestureDetector(
              key: const ValueKey('menu-scrim'),
              behavior: HitTestBehavior.opaque,
              onTap: _dismiss,
              child: CustomPaint(
                painter: _Scrim(
                  hidden ? null : lit,
                  c.primary,
                  (1 - _y.value).clamp(0.0, 1.0),
                ),
              ),
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: GestureDetector(
              key: _sheet,
              onVerticalDragUpdate: _pull,
              onVerticalDragEnd: _let,
              child: FractionalTranslation(
                translation: Offset(0, _y.value),
                child: Material(
                  key: const ValueKey('menu-sheet'),
                  color: c.popover,
                  shape: RoundedRectangleBorder(
                    borderRadius: const BorderRadius.vertical(
                      top: Radius.circular(18),
                    ),
                    side: BorderSide(color: c.border),
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: Padding(
                    padding: EdgeInsets.only(
                      top: _gap,
                      bottom: _gap + mq.padding.bottom,
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (hidden)
                          Padding(
                            key: const ValueKey('menu-preview'),
                            padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
                            child: Text(
                              chatText(widget.item).text,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(color: c.mutedFg),
                            ),
                          ),
                        _labels(context),
                        Divider(height: 1, color: c.border),
                        _menu(context),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// The scrim, with the pressed message's visible part left clear and outlined.
class _Scrim extends CustomPainter {
  const _Scrim(this.lit, this.outline, this.shown);
  final Rect? lit;
  final Color outline;

  /// how far the menu is in: the scrim fades with the sheet
  final double shown;

  @override
  void paint(Canvas canvas, Size size) {
    final all = Path()..addRect(Offset.zero & size);
    final hole = lit == null
        ? null
        : RRect.fromRectAndRadius(lit!, const Radius.circular(12));
    canvas.drawPath(
      hole == null
          ? all
          : Path.combine(PathOperation.difference, all, Path()..addRRect(hole)),
      Paint()..color = Color.fromRGBO(0, 0, 0, .6 * shown),
    );
    if (hole != null) {
      canvas.drawRRect(
        hole,
        Paint()
          ..color = outline.withValues(alpha: outline.a * shown)
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.5,
      );
    }
  }

  @override
  bool shouldRepaint(_Scrim old) =>
      old.lit != lit || old.outline != outline || old.shown != shown;
}
