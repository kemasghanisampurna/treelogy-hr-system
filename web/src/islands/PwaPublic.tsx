/**
 * PWA pieces of the signed-out pages (login, lupa kata sandi): the service
 * worker, so the very first visit already installs it and the browser can
 * offer "Install app", and the install banner rendered inline under the form
 * (as the Next.js pages did), where it never covers the submit button.
 */
import { InstallPrompt } from "@/components/pwa/install-prompt";
import { ServiceWorkerRegister } from "@/components/pwa/service-worker-register";

export default function PwaPublic() {
  return (
    <>
      <ServiceWorkerRegister />
      <InstallPrompt placement="inline" />
    </>
  );
}
