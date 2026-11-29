// The web's millimetre paper (`.grid-pane`) behind a screen: the theme's pane colour and its lines (NbColors.paper).
// It stays still while the content scrolls over it.
import 'package:flutter/material.dart';

import '../theme.dart';

class Paper extends StatelessWidget {
  const Paper({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    return SizedBox.expand(
      child: CustomPaint(
        painter: _Lines(c.paneBg, c.paper),
        isComplex: true,
        child: RepaintBoundary(
          // taps ink this surface; the Scaffold's Material lies under the paper, where its ripples would not show
          child: Material(type: MaterialType.transparency, child: child),
        ),
      ),
    );
  }
}

class _Lines extends CustomPainter {
  _Lines(this.bg, this.lines);

  final Color bg;
  final List<(Color, double)> lines;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawRect(Offset.zero & size, Paint()..color = bg);
    for (final (colour, step) in lines) {
      final ink = Paint()..color = colour;
      for (var i = 0; i * step < size.height; i++) {
        canvas.drawRect(Rect.fromLTWH(0, i * step, size.width, 1), ink);
      }
      for (var i = 0; i * step < size.width; i++) {
        canvas.drawRect(Rect.fromLTWH(i * step, 0, 1, size.height), ink);
      }
    }
  }

  @override
  bool shouldRepaint(_Lines old) => old.bg != bg || old.lines != lines;
}
