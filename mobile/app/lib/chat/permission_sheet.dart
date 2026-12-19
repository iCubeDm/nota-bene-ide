// Asks from the agent. A plain permission (a tool wants to run) opens a bottom sheet over the chat with the whole
// command; a structured prompt (Codex and omp questions, choices with fields) is answered in the feed. Both send what
// the desktop's PermissionCard sends; an answer given anywhere (permission-done) settles them here too.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:nb_protocol/nb_protocol.dart';

import '../l10n/app_localizations.dart';
import '../comments/strings.g.dart';
import '../theme.dart';
import '../ui/blur_band.dart';
import 'feed.dart';
import 'window_tab.dart';

/// The desktop's labels for the agents' own choice ids and texts (web/src/plugins/feed/PermissionCard.tsx).
String choiceLabel(AppLocalizations t, InteractionChoicesItem c) {
  String w(WebKey k) => webString(k, t.localeName);
  if (RegExp(r'^Approve .+ for this session$').hasMatch(c.label)) {
    return w(WebKey.allowSession);
  }
  return switch (c.label) {
        'Allow for this turn' => w(WebKey.allowTurn),
        'Allow for this session' => w(WebKey.allowSession),
        'Deny' || 'Decline' || 'Reject' => w(WebKey.deny),
        'Cancel' => w(WebKey.cancel),
        'Accept' || 'Approve' || 'Allow once' => w(WebKey.allow),
        'Send answers' => w(WebKey.sendAnswers),
        'Always allow' => w(WebKey.allowAlways),
        'Always reject' => t.denyAlways,
        _ => null,
      } ??
      switch (c.id) {
        'accept' => w(WebKey.allow),
        'decline' => w(WebKey.deny),
        'cancel' => w(WebKey.cancel),
        'acceptForSession' => w(WebKey.allowSession),
        _ => c.label,
      };
}

String promptTitle(AppLocalizations t, PermissionItem p) =>
    switch (p.prompt?.title) {
      'Additional Codex permissions' => webString(
        WebKey.codexPermissions,
        t.localeName,
      ),
      'MCP request' => webString(WebKey.nativeMcpRequest, t.localeName),
      final String s => s,
      null => t.allowTool(p.toolName),
    };

/// The `/nb` question's words (issue 776; the web's MoveSessionAsk): the server asks (toolName `nb_move_session`) when `/nb`
/// opens a conversation of another profile. Allow moves or copies it over, Deny starts a new one. Null for any other
/// ask, which keeps the generic card.
({String title, String allow, String deny})? moveAsk(
  AppLocalizations t,
  PermissionItem p,
) {
  if (p.toolName != 'nb_move_session') return null;
  String name(String k) => switch (p.input[k]) {
    {'name': final String n} => n,
    _ => '',
  };
  return (
    title: batchTemplate(BatchKey.profAskFrom, t.localeName, [name('from')]),
    allow: p.input['fork'] == true
        ? batchTemplate(BatchKey.profAskCopy, t.localeName, [name('to')])
        : batchTemplate(BatchKey.profMoveTo, t.localeName, [name('to')]),
    deny: webString(WebKey.profAskNew, t.localeName),
  );
}

String permissionBody(PermissionItem p) {
  final i = p.input;
  final v = i['command'] ?? i['file_path'];
  return v != null ? '$v' : const JsonEncoder.withIndent('  ').convert(i);
}

/// Opens the sheet for a plain ask that is still open, and closes it when the ask is answered anywhere.
class PermissionWatcher {
  PermissionWatcher(this.tab, this.context) {
    tab.addListener(_check);
  }

  final WindowTab tab;
  final BuildContext context;
  ModalBottomSheetRoute<void>? _route;
  String? _for;
  final _handled = <String>{};

  void dispose() => tab.removeListener(_check);

  void _check() {
    final f = _for;
    if (f != null && tab.connection.state != TabState.open) {
      // the window went (offline, taken): an answer could not go; the ask opens again when it is back
      _handled.remove(f);
      _close();
      return;
    }
    if (f != null) {
      final it = tab.windowState.feed.items
          .whereType<PermissionItem>()
          .where((p) => p.id == f)
          .firstOrNull;
      if (it == null || it.answer != null) _close();
      return;
    }
    final next = tab.windowState.feed.items.whereType<PermissionItem>().where(
      (p) =>
          p.prompt == null &&
          p.answer == null &&
          !p.archived &&
          !_handled.contains(p.id),
    );
    if (next.isNotEmpty && tab.connection.state == TabState.open) {
      open(next.first);
    }
  }

  void _close() {
    final r = _route;
    _route = null;
    _for = null;
    if (r != null && r.isActive) Navigator.of(context).removeRoute(r);
  }

  /// Opens the sheet for [p] (also from its line in the feed after the sheet was swiped away).
  void open(PermissionItem p) {
    if (_for != null || !context.mounted) return;
    _for = p.id;
    _handled.add(p.id);
    final route = _route = ModalBottomSheetRoute<void>(
      isScrollControlled: true,
      builder: (c) => _Sheet(
        item: p,
        onAnswer: (allow) {
          if (!tab.connection.send(
            ClientMessagePermission(id: p.id, allow: allow),
          )) {
            _handled.remove(p.id);
          }
          _close();
        },
      ),
    );
    Navigator.of(context).push(route).then((_) {
      if (identical(_route, route)) {
        _route = null;
        _for = null;
      }
    });
  }
}

class _Sheet extends StatelessWidget {
  const _Sheet({required this.item, required this.onAnswer});
  final PermissionItem item;
  final void Function(bool allow) onAnswer;

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final move = moveAsk(t, item);
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              move?.title ?? promptTitle(t, item),
              style: Theme.of(context).textTheme.titleMedium,
            ),
            if (move == null) ...[
              const SizedBox(height: 10),
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: MediaQuery.sizeOf(context).height * 0.5,
                ),
                child: Container(
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: c.codeBg,
                    borderRadius: BorderRadius.circular(6),
                    border: Border.all(color: c.border),
                  ),
                  child: SingleChildScrollView(
                    child: SelectableText(
                      permissionBody(item),
                      style: const TextStyle(
                        fontFamily: 'monospace',
                        fontSize: 13,
                      ),
                    ),
                  ),
                ),
              ),
            ],
            const SizedBox(height: 14),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => onAnswer(false),
                    child: Text(
                      move?.deny ?? webString(WebKey.deny, t.localeName),
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: FilledButton(
                    onPressed: () => onAnswer(true),
                    child: Text(
                      move?.allow ?? webString(WebKey.allow, t.localeName),
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// A structured prompt, answered in the feed.
class PromptCard extends StatefulWidget {
  const PromptCard({super.key, required this.item, required this.tab});
  final PermissionItem item;
  final WindowTab tab;

  @override
  State<PromptCard> createState() => _PromptCardState();
}

class _PromptCardState extends State<PromptCard> {
  final _values = <String, TextEditingController>{};

  @override
  void dispose() {
    for (final c in _values.values) {
      c.dispose();
    }
    super.dispose();
  }

  TextEditingController _field(String id) => _values.putIfAbsent(
    id,
    () => TextEditingController()..addListener(() => setState(() {})),
  );

  /// The chosen options (indices) are state of their own, so an option label may hold a comma; the field's text is
  /// only what the user typed.
  final _picks = <String, List<int>>{};

  String _valueOf(InteractionFieldsItem f) {
    final options = f.options ?? const <String>[];
    if (options.isEmpty) return _field(f.id).text;
    final typed = _field(f.id).text.trim();
    return [
      for (final i in _picks[f.id] ?? const <int>[]) options[i],
      if (typed.isNotEmpty) typed,
    ].join(', ');
  }

  void _pick(InteractionFieldsItem f, int i) {
    final picked = _picks[f.id] ?? const <int>[];
    setState(() {
      if (f.multi == true) {
        _picks[f.id] = picked.contains(i)
            ? picked.where((v) => v != i).toList()
            : [...picked, i];
      } else {
        _picks[f.id] = picked.length == 1 && picked.first == i ? [] : [i];
        _field(f.id).clear();
      }
    });
  }

  Widget _fieldView(InteractionFieldsItem f, NbColors c) {
    final options = f.options ?? const <String>[];
    final picked = _picks[f.id] ?? const <int>[];
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (f.header != null && f.header!.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(bottom: 4),
              child: Text(
                f.header!,
                style: TextStyle(fontSize: 12, color: c.mutedFg),
              ),
            ),
          TextField(
            controller: _field(f.id),
            // the feed runs under the floating field: a focused field scrolls clear of it
            scrollPadding: EdgeInsets.fromLTRB(
              20,
              20,
              20,
              20 + BandInset.of(context),
            ),
            obscureText: f.secret == true,
            autocorrect: false,
            onChanged: (_) {
              if (f.multi != true && picked.isNotEmpty) _picks[f.id] = [];
            },
            decoration: InputDecoration(
              labelText: f.label,
              border: const OutlineInputBorder(),
              isDense: true,
            ),
          ),
          for (var i = 0; i < options.length; i++)
            Semantics(
              checked: picked.contains(i),
              inMutuallyExclusiveGroup: f.multi != true,
              child: Material(
                type: MaterialType.transparency,
                child: ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(
                    picked.contains(i)
                        ? (f.multi == true
                              ? Icons.check_box
                              : Icons.radio_button_checked)
                        : (f.multi == true
                              ? Icons.check_box_outline_blank
                              : Icons.radio_button_unchecked),
                    color: picked.contains(i) ? c.accent : c.mutedFg,
                  ),
                  title: Text(options[i]),
                  subtitle:
                      (f.notes != null &&
                          i < f.notes!.length &&
                          f.notes![i].isNotEmpty)
                      ? Text(f.notes![i])
                      : null,
                  onTap: () => _pick(f, i),
                ),
              ),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    final p = widget.item, prompt = p.prompt!;
    final settled = p.answer != null || p.archived;
    final fields = prompt.fields ?? const [];
    final missing = fields.any(
      (f) => f.required == true && _valueOf(f).trim().isEmpty,
    );
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.card,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: settled ? c.borderSoft : c.accent),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            promptTitle(t, p),
            style: const TextStyle(fontWeight: FontWeight.w600),
          ),
          if (p.input.isNotEmpty) ...[
            const SizedBox(height: 6),
            SelectableText(
              permissionBody(p),
              style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
            ),
          ],
          if (settled)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(
                p.archived && p.answer == null
                    ? t.askArchived
                    : (p.answer == true
                          ? (fields.isEmpty
                                ? t.allowed
                                : webString(WebKey.answerSent, t.localeName))
                          : t.denied),
                style: TextStyle(color: c.mutedFg),
              ),
            )
          else ...[
            for (final f in fields) _fieldView(f, c),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final ch in prompt.choices)
                  FilledButton(
                    onPressed:
                        missing &&
                            !const ['cancel', 'decline', 'deny'].contains(ch.id)
                        ? null
                        : () => widget.tab.connection.send(
                            ClientMessagePermission(
                              id: p.id,
                              allow: true,
                              response: InteractionAnswer(
                                choice: ch.id,
                                values_: prompt.fields == null
                                    ? null
                                    : {
                                        for (final f in fields)
                                          f.id: _valueOf(f),
                                      },
                              ),
                            ),
                          ),
                    child: Text(choiceLabel(t, ch)),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}
