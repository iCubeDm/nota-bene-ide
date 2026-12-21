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
  var closed = false;
  void close() {
    if (closed) return;
    closed = true;
    route?.unregisterPopEntry(back);
    entry.remove();
    done.complete();
  }

  back.close = close;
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
    required this.comment,
    required this.onSelectText,
    required this.onReply,
  });

  final WindowTab tab;
  final FeedItem item;
  final AnchorSource source;
  final Rect rect;
  final VoidCallback close;
  final VoidCallback comment;
  final VoidCallback onSelectText;
  final void Function(String quote) onReply;

  @override
  State<_Menu> createState() => _MenuState();
}

class _MenuState extends State<_Menu> {
  bool _all = false;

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
              onTap: widget.close,
              child: CustomPaint(
                painter: _Scrim(hidden ? null : lit, c.primary),
              ),
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 0,
            child: TweenAnimationBuilder<double>(
              tween: Tween(begin: 1, end: 0),
              duration: const Duration(milliseconds: 160),
              curve: Curves.easeOut,
              builder: (_, v, child) => FractionalTranslation(
                translation: Offset(0, v),
                child: child,
              ),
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
        ],
      ),
    );
  }
}

/// The scrim, with the pressed message's visible part left clear and outlined.
class _Scrim extends CustomPainter {
  const _Scrim(this.lit, this.outline);
  final Rect? lit;
  final Color outline;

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
      Paint()..color = const Color(0x99000000),
    );
    if (hole != null) {
      canvas.drawRRect(
        hole,
        Paint()
          ..color = outline
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.5,
      );
    }
  }

  @override
  bool shouldRepaint(_Scrim old) => old.lit != lit || old.outline != outline;
}
