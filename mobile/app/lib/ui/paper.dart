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

/// The web's paper card (.nb-card) on the paper: the theme's card colour, a soft rim, rounded 12, 8 px in from the
/// sides. A list built as it scrolls lays one card in pieces, a row each: [first] closes and rounds its top and leaves
/// the gap above it, [last] its bottom. Only a whole card casts the shadow; a piece's would fall over its neighbour.
class PaperCard extends StatelessWidget {
  const PaperCard({
    super.key,
    this.first = true,
    this.last = true,
    this.margin,
    required this.child,
  });

  final bool first, last;

  /// Room around the card; by default 8 px at the sides and above a first piece.
  final EdgeInsets? margin;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    Radius r(bool round, double v) => round ? Radius.circular(v) : Radius.zero;
    BorderRadius corners(double v) => BorderRadius.only(
      topLeft: r(first, v),
      topRight: r(first, v),
      bottomLeft: r(last, v),
      bottomRight: r(last, v),
    );
    return Container(
      margin: margin ?? EdgeInsets.fromLTRB(8, first ? 8 : 0, 8, 0),
      // the rim is the outer box showing round the inner one
      padding: EdgeInsets.fromLTRB(1, first ? 1 : 0, 1, last ? 1 : 0),
      decoration: BoxDecoration(
        color: c.borderSoft,
        borderRadius: corners(12),
        boxShadow: first && last
            ? const [
                BoxShadow(
                  color: Color(0x40000000),
                  offset: Offset(0, 1),
                  blurRadius: 3,
                ),
              ]
            : null,
      ),
      // the rows ink the card
      child: Material(
        color: c.card,
        borderRadius: corners(11),
        clipBehavior: Clip.antiAlias,
        child: child,
      ),
    );
  }
}
