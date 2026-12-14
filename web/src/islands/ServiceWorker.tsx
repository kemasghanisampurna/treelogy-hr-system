/** Registers the service worker on a page outside the signed-in shell. */
import { ServiceWorkerRegister } from "@/components/pwa/service-worker-register";

export default function ServiceWorker() {
  return <ServiceWorkerRegister />;
}
