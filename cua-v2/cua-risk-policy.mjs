// Canonical Unified CUA Risk Policy (Browser & Desktop shared policy definitions).
// Single source of truth backed by pure data spec ./cua-risk-policy.json.
import { readFileSync } from 'node:fs';
import { defaultOverridesForMode, normalizeV2ModeInput } from './policy-sot.mjs';

const POLICY_SPEC = Object.freeze(
  JSON.parse(readFileSync(new URL('./cua-risk-policy.json', import.meta.url), 'utf8'))
);

const compileSpecRe = entry => new RegExp(entry.source, entry.flags || '');

export const RISK_POLICY_DATA = POLICY_SPEC;

export const SECRET_FIELD_SELECTOR = POLICY_SPEC.secret_field_selector;

export const SECRET_FIELD_NAME_RE = compileSpecRe(POLICY_SPEC.secret_field_name);

export const SENSITIVE_STORAGE_KEY_RE = compileSpecRe(POLICY_SPEC.sensitive_storage_key);

export const PAYMENT_RE = compileSpecRe(POLICY_SPEC.payment);

export const EXPLICIT_PAYMENT_RE = compileSpecRe(POLICY_SPEC.explicit_payment);

export const READ_DETAILS_RE = compileSpecRe(POLICY_SPEC.read_details);

export const AMOUNT_OR_PAYEE_RE = compileSpecRe(POLICY_SPEC.amount_or_payee);

export const FINANCIAL_CONFIRM_CONTEXT_RE = compileSpecRe(POLICY_SPEC.financial_confirm_context);

export const GENERIC_CONFIRM_RE = compileSpecRe(POLICY_SPEC.generic_confirm);

export const DESTRUCTIVE_RE = compileSpecRe(POLICY_SPEC.destructive);

export const DIALOG_DESTRUCTIVE_RE = compileSpecRe(
  POLICY_SPEC.dialog_destructive || { source: '删除|清除|移除|清空|销毁|\\b(?:delete|remove|erase|purge|destroy|wipe|clear\\s+all)\\b', flags: 'i' }
);

export const CLEAR_ONLY_RE = compileSpecRe(POLICY_SPEC.clear_only);

export function isRiskV2Enabled() {
  const raw = String(process.env.GEMINI_CUA_RISK_V2 ?? '1').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

export const FILTER_RESET_EXPLICIT_RE = compileSpecRe(POLICY_SPEC.filter_reset_explicit);

export const FILTER_RESET_BARE_RE = compileSpecRe(POLICY_SPEC.filter_reset_bare);

export const SSO_IDP_HOSTS = Object.freeze([...POLICY_SPEC.sso_idp_hosts]);

export const LOGIN_PATH_RE = compileSpecRe(POLICY_SPEC.login_path);

export const LOGIN_QUERY_PATH_RE = compileSpecRe(POLICY_SPEC.login_query_path);

export const LOGIN_QUERY_PARAM_RE = compileSpecRe(POLICY_SPEC.login_query_param);

export const LOGIN_HOST_PREFIX_RE = compileSpecRe(POLICY_SPEC.login_host_prefix);

export const OTP_RE = compileSpecRe(POLICY_SPEC.otp);

export const LOGIN_PROMPT_RE = compileSpecRe(POLICY_SPEC.login_prompt);

export const IRREVERSIBLE_SUBMIT_HINT_RE = compileSpecRe(POLICY_SPEC.irreversible_submit_hint);

const serializeRe = re => Object.freeze({ source: re.source, flags: re.flags });

// Serializable specification passed into page.evaluate(inspectControls, { riskPolicy: BROWSER_RISK_POLICY_SPEC })
export const BROWSER_RISK_POLICY_SPEC = Object.freeze({
  version: POLICY_SPEC.version,
  secretSelector: SECRET_FIELD_SELECTOR,
  secretName: serializeRe(SECRET_FIELD_NAME_RE),
  payment: serializeRe(PAYMENT_RE),
  explicitPayment: serializeRe(EXPLICIT_PAYMENT_RE),
  readDetails: serializeRe(READ_DETAILS_RE),
  amountOrPayee: serializeRe(AMOUNT_OR_PAYEE_RE),
  financialConfirmContext: serializeRe(FINANCIAL_CONFIRM_CONTEXT_RE),
  genericConfirm: serializeRe(GENERIC_CONFIRM_RE),
  destructive: serializeRe(DESTRUCTIVE_RE),
  dialogDestructive: serializeRe(DIALOG_DESTRUCTIVE_RE),
  clearOnly: serializeRe(CLEAR_ONLY_RE),
  filterResetExplicit: serializeRe(FILTER_RESET_EXPLICIT_RE),
  filterResetBare: serializeRe(FILTER_RESET_BARE_RE)
});

export function normalizeAccessMode(mode) {
  const raw = String(mode || '').trim().toLowerCase();
  if (raw === 'autonomous') return 'autonomous';
  if (raw === 'supervised') return 'supervised';
  if (raw === 'full' || raw === 'trusted') return 'full';
  if (raw === 'readonly' || raw === 'read_only_validation') return 'readonly';
  return 'background';
}

export function isSsoIdpHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  return Boolean(h && SSO_IDP_HOSTS.some(s => h === s || h.endsWith('.' + s)));
}

export function isSsoIdpUrl(address) {
  try {
    return isSsoIdpHost(new URL(address).hostname);
  } catch {
    return false;
  }
}

export function isLoginUrl(address) {
  if (!address) return false;
  try {
    const u = address instanceof URL ? address : new URL(String(address));
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (isSsoIdpHost(host) || LOGIN_HOST_PREFIX_RE.test(host)) return true;
    const hashPath = u.hash ? u.hash.replace(/^#!?/, '').split('?')[0] : '';
    if (LOGIN_PATH_RE.test(u.pathname) || Boolean(hashPath && LOGIN_PATH_RE.test(hashPath))) return true;
    if (
      (LOGIN_QUERY_PATH_RE.test(u.pathname) || Boolean(hashPath && LOGIN_QUERY_PATH_RE.test(hashPath))) &&
      LOGIN_QUERY_PARAM_RE.test(u.search || u.hash)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isSensitiveFieldName(text) {
  return SECRET_FIELD_NAME_RE.test(String(text || '').replace(/\s+/g, ' ').trim());
}

export function isSensitiveStorageKey(key) {
  return SENSITIVE_STORAGE_KEY_RE.test(String(key || ''));
}

export function isClickableDescriptor({ tag = '', type = '', role = '', clickable = undefined, hasOnclick = false } = {}) {
  if (typeof clickable === 'boolean') return clickable;
  const t = String(tag || '').toLowerCase();
  const tp = String(type || '').toLowerCase();
  const r = String(role || '').toLowerCase();
  return (
    t === 'button' ||
    t === 'a' ||
    ['submit', 'button', 'image'].includes(tp) ||
    ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio'].includes(r) ||
    Boolean(hasOnclick)
  );
}

export function isNavigationDescriptor({ tag = '', role = '' } = {}) {
  const t = String(tag || '').toLowerCase();
  const r = String(role || '').toLowerCase();
  return (
    (t === 'a' && r !== 'button') ||
    ['tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem'].includes(r) ||
    (r === 'link' && t !== 'button')
  );
}

export function classifyActionRisk(input = {}) {
  const name = String(input.name ?? input.label ?? '').replace(/\s+/g, ' ').trim();
  const context = String(input.context ?? input.paymentText ?? '').replace(/\s+/g, ' ').trim();
  const type = String(input.type || '').toLowerCase();
  const clickable = isClickableDescriptor(input);
  const isNav = isNavigationDescriptor(input);
  const inDialog = Boolean(input.inDialog);
  const isFilterReset = Boolean(input.isFilterReset);
  const isSubmitLike = input.isSubmitLike === true || ['submit', 'image'].includes(type);
  const hasAmounts = Array.isArray(input.amounts) && input.amounts.length > 0;
  const riskV2 = typeof input.riskV2 === 'boolean' ? input.riskV2 : isRiskV2Enabled();

  const isReadOnlyLabel = Boolean(name && READ_DETAILS_RE.test(name));
  const isReadOnlyContext = Boolean(context && READ_DETAILS_RE.test(context));

  const hasAmountSignal = AMOUNT_OR_PAYEE_RE.test(name) || AMOUNT_OR_PAYEE_RE.test(context) || hasAmounts;
  const hasFinancialContextSignal =
    hasAmountSignal ||
    inDialog ||
    FINANCIAL_CONFIRM_CONTEXT_RE.test(context);

  const directFinancial = riskV2
    ? Boolean(
        clickable &&
          !isReadOnlyLabel &&
          (isNav
            ? inDialog && EXPLICIT_PAYMENT_RE.test(name) && (hasAmountSignal || FINANCIAL_CONFIRM_CONTEXT_RE.test(context))
            : EXPLICIT_PAYMENT_RE.test(name) || (PAYMENT_RE.test(name) && hasFinancialContextSignal))
      )
    : Boolean(
        clickable &&
          !isReadOnlyLabel &&
          (EXPLICIT_PAYMENT_RE.test(name) || PAYMENT_RE.test(name))
      );

  const contextFinancial = riskV2
    ? Boolean(
        clickable &&
          !isNav &&
          !isReadOnlyLabel &&
          (isSubmitLike || GENERIC_CONFIRM_RE.test(name)) &&
          PAYMENT_RE.test(context) &&
          !isReadOnlyContext &&
          (hasAmountSignal || FINANCIAL_CONFIRM_CONTEXT_RE.test(context) || (inDialog && EXPLICIT_PAYMENT_RE.test(context)))
      )
    : Boolean(
        clickable &&
          !isReadOnlyLabel &&
          (isSubmitLike || GENERIC_CONFIRM_RE.test(name)) &&
          PAYMENT_RE.test(context) &&
          !isReadOnlyContext &&
          hasFinancialContextSignal
      );

  const financial = Boolean(directFinancial || contextFinancial);

  const destructive = Boolean(
    clickable &&
      !financial &&
      !isFilterReset &&
      (DESTRUCTIVE_RE.test(name) ||
        (CLEAR_ONLY_RE.test(name) && !isFilterReset) ||
        ((GENERIC_CONFIRM_RE.test(name) || DIALOG_DESTRUCTIVE_RE.test(name)) &&
          inDialog &&
          (DESTRUCTIVE_RE.test(context) || (riskV2 && DIALOG_DESTRUCTIVE_RE.test(context)))) ||
        (isSubmitLike && DESTRUCTIVE_RE.test(context)))
  );

  const riskKind = financial ? 'finance' : destructive ? 'destructive' : null;
  const sensitiveAction = financial || destructive;
  const reviewRequiredModes = financial
    ? ['readonly', 'background', 'full']
    : destructive
      ? ['readonly', 'background']
      : [];

  return {
    risk_kind: riskKind,
    financial,
    destructive,
    sensitive_action: sensitiveAction,
    review_required_modes: reviewRequiredModes
  };
}

export function classifyFinancialAction(input = {}) {
  return classifyActionRisk(input).financial;
}

export function classifyDestructiveAction(input = {}) {
  return classifyActionRisk(input).destructive;
}

function extractActionRiskFlags(riskOrInfo) {
  let isFinancial = false;
  let isDestructive = false;
  let isLogin = false;
  if (typeof riskOrInfo === 'string') {
    const k = riskOrInfo.trim().toLowerCase();
    isLogin = k === 'login' || k === 'needs_user_login';
    isFinancial = k === 'finance' || k === 'financial';
    isDestructive = k === 'destructive';
  } else if (riskOrInfo && typeof riskOrInfo === 'object') {
    isLogin = Boolean(riskOrInfo.login === true || riskOrInfo.risk_kind === 'login' || riskOrInfo.review?.kind === 'login');
    isFinancial = Boolean(
      !isLogin &&
        (riskOrInfo.financial === true ||
          riskOrInfo.risk_kind === 'finance' ||
          riskOrInfo.review?.kind === 'finance')
    );
    isDestructive = Boolean(
      !isLogin &&
        !isFinancial &&
        (riskOrInfo.destructive === true ||
          riskOrInfo.risk_kind === 'destructive' ||
          riskOrInfo.review?.kind === 'destructive' ||
          riskOrInfo.sensitive_action === true)
    );
  }
  return { isLogin, isFinancial, isDestructive };
}

export function reviewDecisionForPolicy(riskOrInfo, accessModeOrPolicy, explicitOverrides = null) {
  const { isLogin, isFinancial, isDestructive } = extractActionRiskFlags(riskOrInfo);
  const res = (required, kind, bypassedGate = null) => ({
    required,
    kind,
    bypassed_gate: bypassedGate,
    bypassed_gates: bypassedGate ? [bypassedGate] : []
  });
  // Login/MFA/captcha is ALWAYS a genuine human-assistance pause in every mode.
  if (isLogin) {
    return res(true, 'login', null);
  }
  if (!isFinancial && !isDestructive) {
    return res(false, null, null);
  }
  const kind = isFinancial ? 'finance' : 'destructive';
  const gateName = isFinancial ? 'confirm_finance' : 'confirm_destructive';

  // Policy v2 object or explicit v2 overrides take authoritative precedence.
  const isPolicyObj = accessModeOrPolicy && typeof accessModeOrPolicy === 'object' && !Array.isArray(accessModeOrPolicy);
  const overrides = (explicitOverrides && typeof explicitOverrides === 'object')
    ? explicitOverrides
    : (isPolicyObj && accessModeOrPolicy.overrides && typeof accessModeOrPolicy.overrides === 'object'
        ? accessModeOrPolicy.overrides
        : null);

  if (overrides) {
    const rawMode = isPolicyObj ? accessModeOrPolicy.mode : (typeof accessModeOrPolicy === 'string' ? accessModeOrPolicy : 'supervised');
    const normV2 = normalizeV2ModeInput(String(rawMode || 'supervised'))?.mode || 'supervised';
    const defaults = defaultOverridesForMode(normV2);
    const effectiveFlag = typeof overrides[gateName] === 'boolean' ? overrides[gateName] : defaults[gateName];
    if (normV2 === 'readonly') {
      return res(true, kind, null);
    }
    return effectiveFlag
      ? res(true, kind, null)
      : res(false, kind, gateName);
  }

  const norm = normalizeAccessMode(isPolicyObj ? (accessModeOrPolicy.access_mode ?? accessModeOrPolicy.mode) : accessModeOrPolicy);
  if (norm === 'autonomous') {
    return res(false, kind, gateName);
  }
  if (norm === 'supervised') {
    return res(true, kind, null);
  }
  if (norm === 'full') {
    return isFinancial
      ? res(true, kind, null)
      : res(false, kind, null);
  }
  return res(true, kind, null);
}

export function reviewRequiredForMode(riskOrInfo, accessModeOrPolicy, explicitOverrides = null) {
  return reviewDecisionForPolicy(riskOrInfo, accessModeOrPolicy, explicitOverrides).required;
}

export default {
  RISK_POLICY_DATA,
  SECRET_FIELD_SELECTOR,
  SECRET_FIELD_NAME_RE,
  SENSITIVE_STORAGE_KEY_RE,
  PAYMENT_RE,
  EXPLICIT_PAYMENT_RE,
  READ_DETAILS_RE,
  AMOUNT_OR_PAYEE_RE,
  FINANCIAL_CONFIRM_CONTEXT_RE,
  GENERIC_CONFIRM_RE,
  DESTRUCTIVE_RE,
  DIALOG_DESTRUCTIVE_RE,
  CLEAR_ONLY_RE,
  FILTER_RESET_EXPLICIT_RE,
  FILTER_RESET_BARE_RE,
  SSO_IDP_HOSTS,
  LOGIN_PATH_RE,
  LOGIN_QUERY_PATH_RE,
  LOGIN_QUERY_PARAM_RE,
  LOGIN_HOST_PREFIX_RE,
  OTP_RE,
  LOGIN_PROMPT_RE,
  IRREVERSIBLE_SUBMIT_HINT_RE,
  BROWSER_RISK_POLICY_SPEC,
  isRiskV2Enabled,
  normalizeAccessMode,
  isSsoIdpHost,
  isSsoIdpUrl,
  isLoginUrl,
  isSensitiveFieldName,
  isSensitiveStorageKey,
  isClickableDescriptor,
  isNavigationDescriptor,
  classifyActionRisk,
  classifyFinancialAction,
  classifyDestructiveAction,
  reviewDecisionForPolicy,
  reviewRequiredForMode
};
