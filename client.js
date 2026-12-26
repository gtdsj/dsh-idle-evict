/**
 * Browser-side settings page for dsh-idle-evict.
 *
 * This file is intentionally a plain module-loader module: DSH serves it
 * directly from the package, so no build step is required. The Host exports
 * the volatile Config schema; this page edits it through the official
 * plugin-row config slot and form.mutate, which persists the values with the
 * profile's configEditor and updates the running plugin in place.
 */

const STYLES = `
.ie-root{display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.ie-form{display:flex;flex-direction:column;margin:0}
.ie-field{display:flex;flex-direction:column;gap:6px;padding:12px 0}
.ie-field+.ie-field{border-top:.5px solid var(--dsw-alias-border-l2)}
.ie-field:first-child{padding-top:0}
.ie-label{min-width:0;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}
.ie-switch-field{flex-direction:row;align-items:flex-start;gap:10px}
.ie-switch-copy{display:flex;flex-direction:column;gap:4px;min-width:0}
.ie-switch{box-sizing:border-box;background:var(--dsw-alias-border-l3);cursor:pointer;border:0;border-radius:999px;flex:none;width:36px;height:20px;padding:2px;position:relative;margin-top:1px}
.ie-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}
.ie-switch:disabled{cursor:default;opacity:.5}
.ie-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.ie-thumb{background:var(--dsw-alias-label-primary-foreground);border-radius:50%;width:16px;height:16px;transition:transform .12s;display:block}
.ie-switch[aria-checked=false] .ie-thumb{background:var(--dsw-alias-switch-thumb)}
.ie-switch[aria-checked=true] .ie-thumb{transform:translate(16px)}
.ie-hint{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}
.ie-input{border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);box-sizing:border-box;width:100%;max-width:420px;height:34px;font:inherit;color:var(--dsw-alias-label-primary);padding:0 12px;font-size:13px;line-height:1.5}
.ie-input:focus-visible{border-color:var(--dsw-alias-state-business-primary);outline:none}
.ie-input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}
.ie-input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.ie-textarea{height:auto;min-height:82px;padding:8px 12px;resize:vertical}
.ie-error{color:var(--dsw-alias-state-error-primary);margin:0;font-size:12px;line-height:1.5}
.ie-muted{color:var(--dsw-alias-label-tertiary);margin:0 0 12px;font-size:12px;line-height:1.5}
.ie-readonly{margin:0 0 8px}
.ie-footer{align-items:flex-start;gap:8px;padding-top:16px;display:flex;flex-direction:column}
.ie-actions{align-items:center;gap:12px;display:flex}
.ie-notice{min-width:0;margin:0;font-size:12px;line-height:1.5}
.ie-notice-ok{color:var(--dsw-alias-label-secondary)}
.ie-notice-error{color:var(--dsw-alias-label-error)}
.ie-save{appearance:none;border-radius:var(--dsw-radius-md);font:inherit;cursor:pointer;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3);border:1px solid #0000;padding:5px 14px;font-size:13px;line-height:1.5}
.ie-save:disabled{opacity:.4;cursor:default}
.ie-save:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.ie-discard{font:inherit;color:var(--dsw-alias-label-secondary);cursor:pointer;background:0 0;border:none;padding:0;font-size:12px;line-height:1.5}
.ie-discard:disabled{cursor:default;opacity:.4}
@media (hover:hover){.ie-discard:hover:not(:disabled){color:var(--dsw-alias-label-primary)}}
`;

window.__ModuleLoader__.load({
  id: 'dsh-idle-evict',

  factory(require) {
    const React = require('react');
    const { createElement: e, useEffect, useRef, useState } = React;

    const NS = 'idleEvict';
    const SLOT = 'plugins.row.config';
    const SLOT_KEY = 'dsh-idle-evict#idle-evict';
    const SWITCH_FIELDS = ['enabled', 'dryRun', 'logEvictions'];
    const DEFAULTS = Object.freeze({
      enabled: true,
      idleTimeoutMs: 1800000,
      sweepIntervalMs: 60000,
      excludeSessionIds: [],
      dryRun: false,
      logEvictions: true,
    });

    const en = {
      summary: 'Dispose idle top-level sessions after their work is saved.',
      loading: 'Loading settings…',
      unavailable: 'These settings are not available right now.',
      readOnly: 'This profile stores plugin settings read-only.',
      enabled: 'Enable idle session eviction',
      enabledHint:
        'Automatically dispose idle top-level sessions. Sessions with active work are always skipped.',
      idleTimeoutMs: 'Idle timeout (ms)',
      idleTimeoutHint:
        'How long a top-level session must stay idle before eviction. Minimum 1000 ms; default 1800000 ms (30 minutes).',
      sweepIntervalMs: 'Check interval (ms)',
      sweepIntervalHint:
        'How often to check for idle sessions. From 1000 to 3600000 ms; default 60000 ms.',
      excludeSessionIds: 'Excluded session IDs',
      excludeSessionIdsHint:
        'These sessions are never evicted. Enter one ID per line, or separate IDs with commas.',
      excludePlaceholder: 'One session ID per line',
      dryRun: 'Dry run',
      dryRunHint: 'Log sessions that would be evicted without flushing or disposing them.',
      logEvictions: 'Log evictions',
      logEvictionsHint: 'Write an info log when a session would be evicted or is evicted.',
      save: 'Save',
      saving: 'Saving…',
      discard: 'Discard changes',
      saved: 'Settings saved.',
      invalidIdleTimeout:
        'Enter a number of at least 1000 milliseconds, or leave blank to use the default.',
      invalidSweepInterval:
        'Enter a number from 1000 to 3600000 milliseconds, or leave blank to use the default.',
      saveRejected: 'The deployment did not accept these values; they were left for you to correct.',
      saveFailed: 'Could not save settings: {message}',
    };

    const zh = {
      summary: '在工作结果已保存后，释放空闲的顶层会话。',
      loading: '正在读取设置…',
      unavailable: '当前无法读取此插件的设置。',
      readOnly: '当前配置只能读取，不能在此保存更改。',
      enabled: '启用空闲会话回收',
      enabledHint: '自动释放空闲的顶层会话；仍在工作的会话始终跳过。',
      idleTimeoutMs: '空闲超时（毫秒）',
      idleTimeoutHint:
        '顶层会话至少空闲多久后可被回收。最小 1000 毫秒；默认 1800000 毫秒（30 分钟）。',
      sweepIntervalMs: '检查间隔（毫秒）',
      sweepIntervalHint: '多久检查一次空闲会话。范围 1000–3600000 毫秒；默认 60000 毫秒。',
      excludeSessionIds: '排除的会话 ID',
      excludeSessionIdsHint: '这些会话永远不会被回收。每行填一个 ID，也可以用逗号分隔。',
      excludePlaceholder: '每行一个会话 ID',
      dryRun: '试运行',
      dryRunHint: '只记录将被回收的会话，不执行 flush 或释放。',
      logEvictions: '记录回收日志',
      logEvictionsHint: '在会话将被回收或已回收时写入 info 日志。',
      save: '保存',
      saving: '正在保存…',
      discard: '放弃修改',
      saved: '设置已保存。',
      invalidIdleTimeout: '请输入不小于 1000 的数字，或留空使用默认值。',
      invalidSweepInterval: '请输入 1000 到 3600000 之间的数字，或留空使用默认值。',
      saveRejected: '部署未接受这些值，请检查后重试。',
      saveFailed: '保存设置失败：{message}',
    };

    function fallbackTranslate(key, params) {
      const template = en[key] ?? key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      );
    }

    const blank = (value) => value === undefined || value === null || String(value).trim() === '';
    const trimmed = (value) => (value === undefined || value === null ? '' : String(value).trim());

    /** Split the textarea into session ids; commas and newlines both work. */
    function splitExcludedIds(text) {
      if (typeof text !== 'string') return [];
      const values = text
        .split(/[\n,]+/)
        .map((part) => part.trim())
        .filter(Boolean);
      return [...new Set(values)];
    }

    /** Coerce the Host snapshot into the six effective field values. */
    function baselineValues(value) {
      const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      const number = (candidate, fallback) =>
        typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : fallback;
      const excluded = Array.isArray(source.excludeSessionIds)
        ? source.excludeSessionIds.filter((item) => typeof item === 'string').join('\n')
        : '';
      return {
        enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULTS.enabled,
        idleTimeoutMs: number(source.idleTimeoutMs, DEFAULTS.idleTimeoutMs),
        sweepIntervalMs: number(source.sweepIntervalMs, DEFAULTS.sweepIntervalMs),
        excludeSessionIds: splitExcludedIds(excluded),
        dryRun: typeof source.dryRun === 'boolean' ? source.dryRun : DEFAULTS.dryRun,
        logEvictions:
          typeof source.logEvictions === 'boolean' ? source.logEvictions : DEFAULTS.logEvictions,
      };
    }

    /** String draft used by controlled inputs. */
    function draftFromValue(value) {
      const current = baselineValues(value);
      return {
        enabled: current.enabled,
        idleTimeoutMs: String(current.idleTimeoutMs),
        sweepIntervalMs: String(current.sweepIntervalMs),
        excludeSessionIds: current.excludeSessionIds.join('\n'),
        dryRun: current.dryRun,
        logEvictions: current.logEvictions,
      };
    }

    /**
     * Validate the draft using the same bounds as Config in lib/config.js.
     * Blank numeric fields are allowed and mean "use the default" (unset).
     */
    function parseDraft(draft) {
      const errors = {};
      const rawIdle = trimmed(draft?.idleTimeoutMs);
      const rawSweep = trimmed(draft?.sweepIntervalMs);
      const idleTimeoutMs = blank(rawIdle) ? DEFAULTS.idleTimeoutMs : Number(rawIdle);
      const sweepIntervalMs = blank(rawSweep) ? DEFAULTS.sweepIntervalMs : Number(rawSweep);

      if (!blank(rawIdle) && (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 1000)) {
        errors.idleTimeoutMs = 'invalidIdleTimeout';
      }
      if (
        !blank(rawSweep) &&
        (!Number.isFinite(sweepIntervalMs) || sweepIntervalMs < 1000 || sweepIntervalMs > 3600000)
      ) {
        errors.sweepIntervalMs = 'invalidSweepInterval';
      }

      return {
        errors,
        values: {
          enabled: draft?.enabled === true,
          idleTimeoutMs,
          sweepIntervalMs,
          excludeSessionIds: splitExcludedIds(draft?.excludeSessionIds),
          dryRun: draft?.dryRun === true,
          logEvictions: draft?.logEvictions === true,
        },
      };
    }

    /**
     * Build the minimal atomic configEditor operations for Save. Values that
     * differ from the effective snapshot are set; a changed numeric field left
     * blank is unset so the schema default applies again.
     */
    function buildMutateOps(draft, currentValue) {
      const checked = parseDraft(draft);
      if (Object.keys(checked.errors).length > 0) return [];
      const current = baselineValues(currentValue);
      const values = checked.values;
      const ops = [];

      for (const key of SWITCH_FIELDS) {
        if (values[key] !== current[key]) {
          ops.push({ op: 'set', path: [key], value: values[key] });
        }
      }

      if (values.idleTimeoutMs !== current.idleTimeoutMs) {
        ops.push(
          blank(draft?.idleTimeoutMs)
            ? { op: 'unset', path: ['idleTimeoutMs'] }
            : { op: 'set', path: ['idleTimeoutMs'], value: values.idleTimeoutMs },
        );
      }
      if (values.sweepIntervalMs !== current.sweepIntervalMs) {
        ops.push(
          blank(draft?.sweepIntervalMs)
            ? { op: 'unset', path: ['sweepIntervalMs'] }
            : { op: 'set', path: ['sweepIntervalMs'], value: values.sweepIntervalMs },
        );
      }

      const before = current.excludeSessionIds;
      const after = values.excludeSessionIds;
      if (before.length !== after.length || before.some((id, index) => id !== after[index])) {
        ops.push({ op: 'set', path: ['excludeSessionIds'], value: after });
      }

      return ops;
    }

    function ApiNotice({ kind, text }) {
      return e(
        'p',
        {
          className: `ie-notice ie-notice-${kind}`,
          role: kind === 'error' ? 'alert' : 'status',
        },
        text,
      );
    }

    function SwitchField({ id, field, label, hint, checked, disabled, onChange, describedBy }) {
      return e(
        'div',
        { className: 'ie-field ie-switch-field' },
        e(
          'button',
          {
            id,
            type: 'button',
            role: 'switch',
            className: 'ie-switch',
            'aria-checked': checked,
            'aria-labelledby': `${id}-label`,
            'aria-describedby': describedBy,
            disabled,
            onClick: () => onChange(field, !checked),
          },
          e('span', { className: 'ie-thumb', 'aria-hidden': 'true' }),
        ),
        e(
          'div',
          { className: 'ie-switch-copy' },
          e('label', { id: `${id}-label`, htmlFor: id, className: 'ie-label' }, label),
          e('p', { id: `${id}-hint`, className: 'ie-hint' }, hint),
        ),
      );
    }

    function PageForm(props) {
      const form = props.form;
      const state = form?.state;
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate;
      const [draft, setDraft] = useState(() => draftFromValue(state?.value));
      const [saving, setSaving] = useState(false);
      const [notice, setNotice] = useState(null);
      const savingRef = useRef(false);
      const revision = state?.revision;
      const status = state?.status;

      // A successful save updates form.state through the Host mirror. While a
      // save is in flight we keep the draft, so a rejected/concurrent update
      // never silently discards the user's edits.
      useEffect(() => {
        if (status !== 'ready' || savingRef.current) return;
        setDraft(draftFromValue(form.state.value));
      }, [revision, status]);

      if (!state) {
        return e('p', { className: 'ie-muted', role: 'status' }, t('unavailable'));
      }
      if (status === 'loading') {
        return e('p', { className: 'ie-muted', role: 'status' }, t('loading'));
      }
      if (status === 'unavailable') {
        return e('p', { className: 'ie-muted', role: 'status' }, t('unavailable'));
      }

      const writable = state.writable === true;
      const checked = parseDraft(draft);
      const errors = checked.errors;
      const invalid = Object.keys(errors).length > 0;
      const ops = invalid ? [] : buildMutateOps(draft, state.value);
      const dirty = ops.length > 0;
      const controlsDisabled = saving || !writable;

      const update = (field, value) => {
        setDraft((previous) => ({ ...previous, [field]: value }));
        setNotice(null);
      };

      const discard = () => {
        setDraft(draftFromValue(state.value));
        setNotice(null);
      };

      const submit = async (event) => {
        event.preventDefault();
        if (!writable || invalid || !dirty || savingRef.current) return;
        savingRef.current = true;
        setSaving(true);
        setNotice(null);
        try {
          const accepted = await form.mutate(ops, state.revision);
          if (accepted) setNotice({ kind: 'ok', text: t('saved') });
          else setNotice({ kind: 'error', text: t('saveRejected') });
        } catch (error) {
          const message = error && typeof error.message === 'string' ? error.message : String(error);
          setNotice({ kind: 'error', text: t('saveFailed', { message }) });
        } finally {
          savingRef.current = false;
          setSaving(false);
        }
      };

      const describedBy = (key) => (errors[key] ? `ie-${key}-hint ie-${key}-error` : `ie-${key}-hint`);

      const switchField = (key) =>
        e(SwitchField, {
          key,
          id: `ie-${key}`,
          field: key,
          label: t(key),
          hint: t(`${key}Hint`),
          checked: draft[key] === true,
          disabled: controlsDisabled,
          onChange: update,
          describedBy: `ie-${key}-hint`,
        });

      const numberField = (key, hintKey, min, max) => {
        const input = e('input', {
          id: `ie-${key}`,
          className: 'ie-input',
          type: 'number',
          inputMode: 'numeric',
          min,
          max,
          step: 1000,
          value: draft[key],
          disabled: controlsDisabled,
          'aria-invalid': Boolean(errors[key]),
          'aria-describedby': describedBy(key),
          onChange: (event) => update(key, event.target.value),
        });
        return e(
          'div',
          { className: 'ie-field', key },
          e('label', { className: 'ie-label', htmlFor: `ie-${key}` }, t(key)),
          input,
          e('p', { id: `ie-${key}-hint`, className: 'ie-hint' }, t(hintKey)),
          errors[key] &&
            e('p', { id: `ie-${key}-error`, className: 'ie-error' }, t(errors[key])),
        );
      };

      const excludedField = e(
        'div',
        { className: 'ie-field', key: 'excludeSessionIds' },
        e(
          'label',
          { className: 'ie-label', htmlFor: 'ie-excludeSessionIds' },
          t('excludeSessionIds'),
        ),
        e('textarea', {
          id: 'ie-excludeSessionIds',
          className: 'ie-input ie-textarea',
          rows: 3,
          spellCheck: 'false',
          autoCapitalize: 'off',
          autoCorrect: 'off',
          placeholder: t('excludePlaceholder'),
          value: draft.excludeSessionIds,
          disabled: controlsDisabled,
          'aria-describedby': 'ie-excludeSessionIds-hint',
          onChange: (event) => update('excludeSessionIds', event.target.value),
        }),
        e(
          'p',
          { id: 'ie-excludeSessionIds-hint', className: 'ie-hint' },
          t('excludeSessionIdsHint'),
        ),
      );

      return e(
        'form',
        { className: 'ie-form', onSubmit: submit, noValidate: true },
        !writable && e('p', { className: 'ie-muted ie-readonly', role: 'status' }, t('readOnly')),
        switchField('enabled'),
        numberField('idleTimeoutMs', 'idleTimeoutHint', 1000),
        numberField('sweepIntervalMs', 'sweepIntervalHint', 1000, 3600000),
        excludedField,
        switchField('dryRun'),
        switchField('logEvictions'),
        e(
          'div',
          { className: 'ie-footer' },
          notice && e(ApiNotice, notice),
          e(
            'div',
            { className: 'ie-actions' },
            dirty &&
              writable &&
              e(
                'button',
                {
                  type: 'button',
                  className: 'ie-discard',
                  onClick: discard,
                  disabled: saving,
                },
                t('discard'),
              ),
            e(
              'button',
              {
                type: 'submit',
                className: 'ie-save',
                disabled: controlsDisabled || invalid || !dirty,
              },
              saving ? t('saving') : t('save'),
            ),
          ),
        ),
      );
    }

    function IdleEvictSettings(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate;
      if (props.view === 'summary') return t('summary');
      return e(PageForm, props);
    }

    function apply(ctx) {
      ctx.effect(
        () => ctx.locale.register(NS, { en, zh }),
        'dsh-idle-evict: settings dictionaries',
      );
      ctx.effect(
        () =>
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register(
              {
                name: SLOT,
                key: SLOT_KEY,
                locale: NS,
              },
              IdleEvictSettings,
            ),
          ),
        'dsh-idle-evict: settings page',
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply,
      _internals: {
        DEFAULTS,
        splitExcludedIds,
        baselineValues,
        draftFromValue,
        parseDraft,
        buildMutateOps,
        fallbackTranslate,
        dictionaries: { en, zh },
      },
    };
  },

  meta: () => ({
    stylesheets: {
      'src/client/idle-evict-settings.css': { text: () => STYLES },
    },
  }),
});
