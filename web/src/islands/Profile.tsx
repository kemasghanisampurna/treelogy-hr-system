/**
 * Profil: the Next.js profile page as one island.
 *
 * The view is the Next.js component, fed by `profile.page`, which computes what
 * ProfilePage() did on the server: the caller's employee record, their manager,
 * their contracts and the headline contract status. As in the Next.js page the
 * view itself is not given the locale (its texts stay Indonesian); the contracts
 * card inside it follows the locale.
 */
import { LocaleProvider } from "@/components/layout/locale-context";
import { ProfileView } from "@/components/profile/profile-view";
import { ToastProvider } from "@/components/ui/toast";
import type { Locale } from "@/lib/i18n";
import type { ContractType, Employee, EmployeeContract } from "@/lib/types";

/** Answer of the `profile.page` operation (migration 0102). */
export interface ProfilePageData {
  emp: Employee | null;
  /** Name and position only; private fields are blanked. */
  manager: Employee | null;
  contracts: EmployeeContract[];
  contractType: ContractType | null;
  contractEndDate: string | null;
  contractEndsInDays: number | null;
}

export interface ProfileProps {
  locale: Locale;
  initial: ProfilePageData;
  roleName: string;
  fallbackName: string;
  fallbackEmail: string;
}

export default function Profile({ locale, initial, roleName, fallbackName, fallbackEmail }: ProfileProps) {
  return (
    <LocaleProvider locale={locale}>
      <ToastProvider>
        <ProfileView
          emp={initial.emp ?? undefined}
          manager={initial.manager ?? undefined}
          roleName={roleName}
          fallbackName={fallbackName}
          fallbackEmail={fallbackEmail}
          contracts={initial.contracts}
          contractType={initial.contractType}
          contractEndDate={initial.contractEndDate}
          contractEndsInDays={initial.contractEndsInDays}
        />
      </ToastProvider>
    </LocaleProvider>
  );
}
