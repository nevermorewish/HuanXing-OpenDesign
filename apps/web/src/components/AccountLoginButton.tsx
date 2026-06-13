// Account login affordance for the home topbar.
//
// Shows a "Sign in" button when logged out, or the account username when
// logged in (click to re-open the dialog / manage). The actual login + model
// selection happens in AccountLoginDialog; this is just the entry point.

import { Button } from '@open-design/components';
import type { AccountStatus } from '@open-design/contracts';
import { useT } from '../i18n';
import { RemixIcon } from './RemixIcon';

interface Props {
  status: AccountStatus | null;
  onOpen: () => void;
}

export function AccountLoginButton({ status, onOpen }: Props) {
  const t = useT();
  if (status?.loggedIn) {
    return (
      <button
        type="button"
        className="account-login-chip od-tooltip"
        onClick={onOpen}
        title={status.username}
        data-tooltip={status.username}
        data-tooltip-placement="bottom"
        aria-label={status.username}
        data-testid="account-login-chip"
      >
        <RemixIcon name="user-line" size={14} />
        <span className="account-login-chip__label">{status.username}</span>
      </button>
    );
  }
  return (
    <Button
      variant="ghost"
      onClick={onOpen}
      data-testid="account-login-button"
    >
      {t('account.signIn')}
    </Button>
  );
}
