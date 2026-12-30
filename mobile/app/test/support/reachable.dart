// Every control on the screen can be tapped: whole on the screen, under nothing, clear of its neighbours. Checked at
// each settled frame of every test (flutter_test_config.dart), so a state a test reaches is a state that is checked.
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';

/// Fails a test in which a settled frame had a control that cannot be tapped.
void watchControls(TestWidgetsFlutterBinding binding) {
  final faults = <String>{};
  // a frame under a finger is on its way somewhere
  var fingers = 0;
  binding.pointerRouter.addGlobalRoute((e) {
    if (e is PointerDownEvent) fingers++;
    if (e is PointerUpEvent || e is PointerCancelEvent) fingers--;
  });
  binding.addPersistentFrameCallback((_) {
    binding.addPostFrameCallback((_) {
      if (fingers > 0 ||
          binding.hasScheduledFrame ||
          binding.transientCallbackCount > 0) {
        return;
      }
      faults.addAll(controlFaults());
    });
  });
  setUp(() => fingers = 0);
  tearDown(() {
    final found = faults.join('\n');
    faults.clear();
    if (found.isNotEmpty) fail('Controls that cannot be tapped:\n$found');
  });
}

/// What is wrong with the controls on the screen now, a line each.
List<String> controlFaults() {
  final binding = TestWidgetsFlutterBinding.instance;
  final root = binding.rootElement;
  if (root == null) return const [];
  final view = binding.platformDispatcher.implicitView!;
  final screen = Offset.zero & (view.physicalSize / view.devicePixelRatio);
  final found = <({String name, RenderBox box, Rect rect})>[];
  final system = <RenderObject>[];
  void visit(Element e, {bool paged = false}) {
    final w = e.widget;
    // what scrolls may be anywhere, but the page of a PageView in front is a screen like any other
    if (w is Scrollable) {
      if (w.controller is! PageController) return;
      paged = true;
    }
    if (w is IgnorePointer && w.ignoring) return;
    // the system's handles and Copy menu lie over the text they are about
    if (_system(w)) {
      final box = e.renderObject;
      if (box != null) system.add(box);
      return;
    }
    // a route under another takes no taps
    if (_taps(w) && _inFront(e)) {
      final box = e.renderObject;
      if (box is RenderBox && box.hasSize && !box.size.isEmpty) {
        final rect = MatrixUtils.transformRect(
          box.getTransformTo(null),
          Offset.zero & box.size,
        );
        final aside =
            rect.right <= screen.left + .5 || rect.left >= screen.right - .5;
        // a scrim: only what comes after it, its menu, takes taps
        if (_covers(rect, screen)) {
          found.clear();
          e.debugVisitOnstageChildren(visit);
          return;
        }
        if (!paged || !aside) found.add((name: _name(e), box: box, rect: rect));
        return;
      }
    }
    e.debugVisitOnstageChildren((c) => visit(c, paged: paged));
  }

  visit(root);
  final faults = <String>[];
  for (final (i, c) in found.indexed) {
    if (!_covers(screen, c.rect)) {
      faults.add('${c.name} ${_at(c.rect)} is off the screen ${screen.size}');
      continue;
    }
    final hit = HitTestResult();
    binding.hitTestInView(hit, c.rect.center, view.viewId);
    bool gets(RenderObject box) => hit.path.any((h) => _within(h.target, box));
    if (system.any(gets)) continue;
    if (!gets(c.box)) {
      faults.add('${c.name} ${_at(c.rect)} does not get a tap at its middle');
    }
    for (final o in found.skip(i + 1)) {
      final both = c.rect.intersect(o.rect);
      if (both.width > 1 &&
          both.height > 1 &&
          !_covers(c.rect, o.rect) &&
          !_covers(o.rect, c.rect)) {
        faults.add(
          '${c.name} ${_at(c.rect)} overlaps ${o.name} ${_at(o.rect)}',
        );
      }
    }
  }
  return faults;
}

/// Whether [e]'s route is the front one, and so is the route its navigator is in: a sheet of the app's navigator lies
/// over a pane that has its own.
bool _inFront(BuildContext e) {
  final route = ModalRoute.of(e);
  if (route == null) return true;
  final navigator = route.navigator;
  return route.isCurrent && (navigator == null || _inFront(navigator.context));
}

/// Half a pixel of rounding is let go.
bool _covers(Rect a, Rect b) =>
    a.left <= b.left + .5 &&
    a.top <= b.top + .5 &&
    a.right >= b.right - .5 &&
    a.bottom >= b.bottom - .5;

bool _taps(Widget w) => switch (w) {
  ButtonStyleButton(:final enabled) => enabled,
  IconButton(:final onPressed) => onPressed != null,
  InkResponse(:final onTap) => onTap != null,
  GestureDetector(:final onTap) => onTap != null,
  Switch(:final onChanged) => onChanged != null,
  Semantics(:final properties) =>
    properties.button == true && properties.onTap != null,
  Slider(:final onChanged) => onChanged != null,
  _ => false,
};

bool _system(Widget w) =>
    w is TextSelectionToolbar ||
    w is AdaptiveTextSelectionToolbar ||
    '${w.runtimeType}' == '_SelectionHandleOverlay';

bool _within(HitTestTarget t, RenderObject box) {
  for (
    RenderObject? o = t is RenderObject ? t : null;
    o != null;
    o = o.parent
  ) {
    if (identical(o, box)) return true;
  }
  return false;
}

String _at(Rect r) =>
    '(${r.left.round()},${r.top.round()} ${r.width.round()}x${r.height.round()})';

/// The control's key, else the nearest one above it, with its type.
String _name(Element e) {
  Key? key = e.widget.key;
  if (key == null) {
    e.visitAncestorElements((a) {
      key = a.widget.key;
      return key is! ValueKey;
    });
  }
  return '${e.widget.runtimeType} $key';
}
