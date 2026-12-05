// Work Hub Connect (Clerk + relay) is off by default. Supply your own deployment through
// EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY / EXPO_PUBLIC_T3CODE_RELAY_URL at build time. The relay
// default is a non-resolving placeholder (RFC 2606); upstream's Clerk key and relay are not used.
export const CLERK_PUBLISHABLE_KEY = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() ?? "";
export const CLERK_RELAY_JWT_TEMPLATE =
  process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE?.trim() || "work-hub-relay";
export const RELAY_URL =
  process.env.EXPO_PUBLIC_T3CODE_RELAY_URL?.trim() || "https://relay.work-hub.example";
