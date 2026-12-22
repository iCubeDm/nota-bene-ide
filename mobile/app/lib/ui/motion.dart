// How what the finger moved settles once it lets go: a spring that starts at the finger's speed, aimed at the rest
// point nearest where the flick was heading, and no motion at all when the system asks for none.
import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/physics.dart';
import 'package:flutter/widgets.dart';

/// A spring by its damping ratio (1: no overshoot) and response (seconds to reach the target), with unit mass.
SpringDescription spring({double damping = 1, double response = .3}) {
  final w = 2 * math.pi / response;
  return SpringDescription(mass: 1, stiffness: w * w, damping: 2 * damping * w);
}

/// Where a release at [velocity] (units a second) from [at] would come to rest: Apple's projection with a scroll's
/// deceleration rate.
double projected(double at, double velocity, {double rate = .998}) =>
    at + velocity / 1000 * rate / (1 - rate);

/// The system asks for no animations (Android's Remove animations).
bool still(BuildContext context) => MediaQuery.disableAnimationsOf(context);

/// [d], or none when the system asks for no animations.
Duration motion(BuildContext context, Duration d) =>
    still(context) ? Duration.zero : d;

/// Runs [c] (unbounded, in the moved value's units) from where it is to [to], starting at [velocity]; at once when the
/// system asks for no animations.
TickerFuture settle(
  BuildContext context,
  AnimationController c,
  double to, {
  double velocity = 0,
}) {
  if (still(context)) {
    c.value = to;
    return TickerFuture.complete();
  }
  final run = c.animateWith(SpringSimulation(spring(), c.value, to, velocity));
  // a spring stops within its tolerance of the target: land on it
  unawaited(run.whenComplete(() => c.value = to));
  return run;
}
