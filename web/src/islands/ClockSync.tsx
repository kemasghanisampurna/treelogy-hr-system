/**
 * Sends clock taps left in the offline queue, on every page (as the Next.js
 * dashboard layout did). Without a refresh provider, a successful send
 * reloads the page so it shows the recorded clock.
 */
import { ClockSync } from "@/components/attendance/clock-sync";

export default function ClockSyncIsland() {
  return <ClockSync />;
}
