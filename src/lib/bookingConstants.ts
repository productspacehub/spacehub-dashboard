// The booking tool's module types, as stored in the shared bookings table's
// module_type column. The booking tool itself lives in its own app
// (spacehub-booking), which owns these tables and the full list of statuses
// and per-module behaviour. The dashboard only reads bookings for the Booking
// Activity card and the daily digest, so it keeps just the module list and
// labels. If a module is added there, add it here too.
export const MODULE_TYPES = ["shared_storage", "co_working", "meeting_room", "studio"] as const;
export type ModuleType = (typeof MODULE_TYPES)[number];

export const MODULE_LABELS: Record<ModuleType, string> = {
  shared_storage: "Shared Storage",
  co_working: "Co-working",
  meeting_room: "Meeting Room",
  studio: "Studio",
};
