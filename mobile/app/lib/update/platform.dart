// The Android side of the app's own update (Updates.kt's `nb/update` channel).
import 'package:flutter/services.dart';

abstract class UpdatePlatform {
  /// The folder downloads go to; Android may empty it.
  Future<String> dir();

  /// Whether Android lets this app install packages.
  Future<bool> allowed();

  /// Opens Android's switch for it.
  Future<void> openSettings();

  /// Hands the APK at [path] to Android's installer. Fails when its sum is not [sha256].
  Future<void> install(String path, String sha256);
}

class ChannelUpdate implements UpdatePlatform {
  static const _channel = MethodChannel('nb/update');

  @override
  Future<String> dir() async => (await _channel.invokeMethod<String>('dir'))!;

  @override
  Future<bool> allowed() async =>
      await _channel.invokeMethod<bool>('allowed') ?? false;

  @override
  Future<void> openSettings() => _channel.invokeMethod('settings');

  @override
  Future<void> install(String path, String sha256) =>
      _channel.invokeMethod('install', {'path': path, 'sha256': sha256});
}
