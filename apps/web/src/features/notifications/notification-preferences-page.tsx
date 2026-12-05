import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { useOrg } from '@/features/organizations/org-context';
import { toastError } from '@/lib/toast-error';
import { NOTIFICATION_TEXT } from './notification-meta';
import { useNotificationPreferences, useUpdatePreference } from './use-notifications';

/** One switch per kind. Saved straight away through the API; the server's answer is shown. */
export function NotificationPreferencesPage() {
  const { org } = useOrg();
  const prefs = useNotificationPreferences(org.id);
  const update = useUpdatePreference(org.id);

  return (
    <section aria-labelledby="notif-prefs" className="space-y-4">
      <div>
        <h2 id="notif-prefs" className="text-lg font-semibold">
          Notifications
        </h2>
        <p className="text-muted-foreground text-sm">
          Choose what you are told about in {org.name}. These settings only apply to this
          organization.
        </p>
      </div>
      {prefs.isPending && <p role="status">Loading preferences…</p>}
      {prefs.isError && <p role="alert">Preferences could not be loaded.</p>}
      {prefs.data && (
        <ul className="divide-y rounded-md border">
          {prefs.data.preferences.map((p) => {
            const id = `pref-${p.type}`;
            return (
              <li key={p.type} className="flex items-center gap-3 px-4 py-3">
                <Checkbox
                  id={id}
                  checked={p.inApp}
                  disabled={update.isPending}
                  onCheckedChange={(v) =>
                    update.mutate({ type: p.type, inApp: v === true }, { onError: toastError })
                  }
                />
                <Label htmlFor={id} className="flex-1 font-normal">
                  {NOTIFICATION_TEXT[p.type].preference}
                </Label>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
