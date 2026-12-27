// The menu over a comment target (a paragraph of a reply, a block of an HTML page): one bubble of the quick labels above
// it (the first five and a chevron that grows the same bubble into all of them, named), and below it a bar with
// Comment, Pin (in a reply) and Copy. A press outside the target and the menu is [TargetMenu.onOutside].
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../chat/message_menu.dart' show barLabels;
import '../l10n/app_localizations.dart';
import '../theme.dart';
import '../ui/motion.dart';
import '../ui/nb_icon.dart';
import 'strings.g.dart';

const _bar = 48.0;
const _chip = 44.0;
const _gap = 6.0;
const _edge = 8.0;

class TargetMenu extends StatefulWidget {
  const TargetMenu({
    super.key,
    required this.target,
    required this.bounds,
    required this.onOutside,
    required this.onLabel,
    required this.onComment,
    required this.onCopy,
    this.pin = false,
  });

  /// the target and the room the menu keeps inside, in this widget's coordinates
  final Rect target, bounds;
  final VoidCallback onOutside, onComment, onCopy;
  final void Function(QuickLabel) onLabel;

  /// a reply's Pin (not yet working, shown dimmed)
  final bool pin;

  @override
  State<TargetMenu> createState() => _TargetMenuState();
}

class _TargetMenuState extends State<TargetMenu> {
  bool _all = false;

  @override
  Widget build(BuildContext context) {
    final para = widget.target, bounds = widget.bounds;
    final c = Theme.of(context).extension<NbColors>()!;
    final width = MediaQuery.sizeOf(context).width;
    return Material(
      type: MaterialType.transparency,
      child: Stack(
        children: [
          // a press outside the popup and the paragraph clears the target; the press goes on to what is under it
          Positioned.fill(
            child: Listener(
              behavior: HitTestBehavior.translucent,
              onPointerDown: (e) {
                if (!para.contains(e.localPosition)) widget.onOutside();
              },
            ),
          ),
          Positioned.fill(
            child: CustomMultiChildLayout(
              delegate: _Place(para, bounds),
              children: [
                LayoutId(
                  id: #bubble,
                  child: _Panel(
                    c: c,
                    pad: 4,
                    child: _labels(context, math.min(width - 2 * _edge, 336)),
                  ),
                ),
                LayoutId(
                  id: #bar,
                  child: _Panel(c: c, pad: 0, child: _actions(context)),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _labels(BuildContext context, double gridWidth) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final lang = Localizations.localeOf(context).languageCode;
    final fold = IconButton(
      key: const ValueKey('para-more'),
      tooltip: t.labelsAll,
      visualDensity: VisualDensity.compact,
      constraints: const BoxConstraints.tightFor(width: _chip, height: _chip),
      padding: EdgeInsets.zero,
      color: c.mutedFg,
      icon: Icon(_all ? Icons.expand_less : Icons.expand_more),
      onPressed: () => setState(() => _all = !_all),
    );
    Widget content;
    if (!_all) {
      // wraps when the screen is narrower than the six, as at a large interface size
      content = Wrap(
        key: const ValueKey('para-labels'),
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          for (final l in barLabels)
            Tooltip(
              message: l.textIn(lang),
              child: InkResponse(
                onTap: () => widget.onLabel(l),
                radius: _chip / 2,
                child: SizedBox.square(
                  dimension: _chip,
                  child: Center(
                    child: Text(l.emoji, style: const TextStyle(fontSize: 24)),
                  ),
                ),
              ),
            ),
          fold,
        ],
      );
    } else {
      final cell = (gridWidth - 16) / 4;
      // the cell grows with the text scale: the emoji and two lines of the name
      final sc = MediaQuery.textScalerOf(context);
      final iconH = math.max(30.0, sc.scale(24) * 1.25);
      final cellH = math.max(66.0, 7 + iconH + 2 * sc.scale(11) * 1.15);
      Widget one(Widget top, String name, VoidCallback onTap, {Color? color}) =>
          InkWell(
            onTap: onTap,
            borderRadius: BorderRadius.circular(8),
            child: SizedBox(
              width: cell,
              height: cellH,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(2, 4, 2, 2),
                child: Column(
                  children: [
                    SizedBox(
                      height: iconH,
                      child: Center(child: top),
                    ),
                    Text(
                      name,
                      textAlign: TextAlign.center,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11,
                        height: 1.15,
                        color: color ?? c.foreground,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          );
      content = SizedBox(
        key: const ValueKey('para-labels'),
        width: gridWidth - 16,
        child: Wrap(
          children: [
            for (final l in quickLabels)
              one(
                Text(l.emoji, style: const TextStyle(fontSize: 24)),
                l.textIn(lang),
                () => widget.onLabel(l),
              ),
            KeyedSubtree(
              key: const ValueKey('para-more'),
              child: one(
                Icon(Icons.expand_less, color: c.mutedFg),
                t.paragraphLess,
                () => setState(() => _all = false),
                color: c.mutedFg,
              ),
            ),
          ],
        ),
      );
    }
    return AnimatedSize(
      duration: motion(context, const Duration(milliseconds: 150)),
      alignment: Alignment.bottomLeft,
      // a low feed or a large text leaves less room than all the labels take
      child: SingleChildScrollView(child: content),
    );
  }

  Widget _actions(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    Widget button(Widget icon, String label, VoidCallback? onTap) {
      final color = onTap == null
          ? c.mutedFg.withValues(alpha: 0.5)
          : c.foreground;
      return InkWell(
        onTap: onTap,
        child: SizedBox(
          height: _bar,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                IconTheme.merge(
                  data: IconThemeData(color: color, size: 18),
                  child: icon,
                ),
                const SizedBox(width: 8),
                Text(label, style: TextStyle(color: color, fontSize: 14)),
              ],
            ),
          ),
        ),
      );
    }

    return Wrap(
      key: const ValueKey('para-bar'),
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        button(const NbIcon(NbGlyph.comments), t.comment, widget.onComment),
        // pins come with their own feature
        if (widget.pin)
          button(const Icon(Icons.push_pin_outlined), t.paragraphPin, null),
        button(const NbIcon(NbGlyph.copy), t.menuCopy, widget.onCopy),
      ],
    );
  }
}

/// The bubble above the paragraph and the bar below it, or above it too, under the bubble, when there is no room below.
/// With no room there either they go over the paragraph, inside the feed and clear of each other: the bubble scrolls in
/// what the bar leaves. Both start at the paragraph's left edge unless the screen's edge is in the way.
class _Place extends MultiChildLayoutDelegate {
  _Place(this.para, this.bounds);
  final Rect para, bounds;

  @override
  void performLayout(Size size) {
    final wide = size.width - 2 * _edge;
    final a = layoutChild(#bar, BoxConstraints.loose(Size(wide, size.height)));
    final b = layoutChild(
      #bubble,
      BoxConstraints.loose(
        Size(wide, math.max(0, bounds.height - a.height - 2 * _gap)),
      ),
    );
    double x(Size s) => math
        .min(para.left, size.width - _edge - s.width)
        .clamp(_edge, double.infinity);
    var at = math.min(para.bottom + _gap, bounds.bottom - a.height);
    var bt = para.top - _gap - b.height;
    if (at < para.bottom) {
      final above = para.top - _gap - a.height;
      if (above - _gap - b.height >= bounds.top) {
        at = above;
        bt = above - _gap - b.height;
      } else {
        bt = math.min(bt, at - _gap - b.height);
      }
    }
    bt = math.max(bt, bounds.top + _gap);
    at = math.max(at, bt + b.height + _gap);
    positionChild(#bubble, Offset(x(b), bt));
    positionChild(#bar, Offset(x(a), at));
  }

  @override
  bool shouldRelayout(_Place old) => old.para != para || old.bounds != bounds;
}

class _Panel extends StatelessWidget {
  const _Panel({required this.c, required this.pad, required this.child});
  final NbColors c;
  final double pad;
  final Widget child;

  @override
  Widget build(BuildContext context) => Container(
    padding: EdgeInsets.all(pad),
    decoration: BoxDecoration(
      color: c.popover,
      borderRadius: BorderRadius.circular(24),
      border: Border.all(color: c.border),
      boxShadow: const [BoxShadow(color: Color(0x44000000), blurRadius: 12)],
    ),
    child: ClipRRect(borderRadius: BorderRadius.circular(24), child: child),
  );
}
