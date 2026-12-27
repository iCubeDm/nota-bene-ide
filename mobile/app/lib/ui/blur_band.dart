// The blur under floating chrome (the header and tabs on top, the message field below), as in Telegram: what scrolls
// under it is blurred and dimmed: on top strongest at the screen's edge and fading to clear toward the feed, below
// evenly from the field's top edge.
// One backdrop filter per band, shared through the nearest BackdropGroup.
import 'dart:ui' show ImageFilter;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';

import '../theme.dart';

/// The blurred band: [top] puts it at the top, strongest at its top edge and fading to clear toward the feed; the bottom
/// band is one even blur from its top edge (the field's) down. The top band's blur is stepped, strips of less sigma toward
/// its clear end (a backdrop filter inside a mask would read an empty layer and blur nothing), and its dimming is a
/// gradient. Passes touches through: the solid parts of the chrome take their own.
class BlurBand extends StatelessWidget {
  const BlurBand({super.key, required this.top});
  final bool top;

  Widget _strip(double sigma) => ClipRect(
    child: BackdropFilter.grouped(
      filter: ImageFilter.blur(
        sigmaX: sigma,
        sigmaY: sigma,
        // the edge of a strip repeats what is at it, not the see-through nothing outside
        tileMode: TileMode.mirror,
      ),
      child: const SizedBox.expand(),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final tint = ColoredBox(color: c.paneBg.withValues(alpha: 0.55));
    return IgnorePointer(
      child: ExcludeSemantics(
        child: top
            ? Stack(
                children: [
                  // the last stretch before the clear end is not blurred at all
                  Positioned.fill(
                    child: Column(
                      children: [
                        Expanded(flex: 4, child: _strip(12)),
                        Expanded(flex: 3, child: _strip(5)),
                        const Spacer(flex: 3),
                      ],
                    ),
                  ),
                  Positioned.fill(
                    child: ShaderMask(
                      blendMode: BlendMode.dstIn,
                      shaderCallback: (r) => LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: [
                          for (final a in const [1.0, 1.0, 0.0])
                            Colors.black.withValues(alpha: a),
                        ],
                        stops: const [0.0, 0.4, 1.0],
                      ).createShader(r),
                      child: tint,
                    ),
                  ),
                ],
              )
            : Stack(
                children: [
                  Positioned.fill(child: _strip(12)),
                  Positioned.fill(child: tint),
                ],
              ),
      ),
    );
  }
}

/// The room the floating chrome takes at the bottom of a feed (the field, its strip and the nav bar), for what scrolls
/// into view in it.
class BandInset extends InheritedNotifier<ValueNotifier<double>> {
  const BandInset({
    super.key,
    required ValueNotifier<double> inset,
    required super.child,
  }) : super(notifier: inset);

  static double of(BuildContext context) =>
      context
          .dependOnInheritedWidgetOfExactType<BandInset>()
          ?.notifier
          ?.value ??
      0;
}

/// The height of the row of round buttons floating over the field (44 and 12 under them).
const floatingRow = 56.0;

/// Whether a floating button other than Stop (the paperclip once text is typed, ⇤ and ⇥) sits over the bottom of the
/// feed: the composer says so, the feed keeps its last message clear of it as it does of Stop. [band] is the top of the
/// floating band, which ⇤ and ⇥ float above (over the strips in the band they would cover their buttons).
class FloatingRoom extends InheritedWidget {
  const FloatingRoom({
    super.key,
    required this.clip,
    required this.band,
    required super.child,
  });
  final ValueNotifier<bool> clip;
  final LayerLink band;

  static ValueNotifier<bool>? maybeOf(BuildContext context) =>
      context.getInheritedWidgetOfExactType<FloatingRoom>()?.clip;

  static LayerLink? bandOf(BuildContext context) =>
      context.getInheritedWidgetOfExactType<FloatingRoom>()?.band;

  @override
  bool updateShouldNotify(FloatingRoom old) =>
      clip != old.clip || band != old.band;
}

/// Reports its child's size after layout, when it changes: the floating band's height, which the feed keeps clear.
class SizeReporter extends SingleChildRenderObjectWidget {
  const SizeReporter({super.key, required this.onSize, super.child});
  final ValueChanged<Size> onSize;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      RenderSizeReporter(onSize);

  @override
  void updateRenderObject(
    BuildContext context,
    RenderSizeReporter renderObject,
  ) => renderObject.onSize = onSize;
}

class RenderSizeReporter extends RenderProxyBox {
  RenderSizeReporter(this.onSize);
  ValueChanged<Size> onSize;
  Size? _last;

  @override
  void performLayout() {
    super.performLayout();
    if (size == _last) return;
    _last = size;
    // never setState during layout
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (attached) onSize(size);
    });
  }
}
