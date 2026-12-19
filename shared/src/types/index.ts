// @burgonomics/shared types

// Re-export commonly used types
export interface GeoCoordinates {
  lat: number;
  lng: number;
}

export interface DeviceInfo {
  device: string;
  browser: string;
  os: string;
}

// The Porter booking/quote payload interfaces that used to live here were
// dead surface: nothing in the workspace imported them, and the Functions
// client (functions/src/modules/porter/client.ts) declares its own. They were
// removed rather than marked @deprecated (W24-R7-F09).
// GeoCoordinates and DeviceInfo above duplicate their canonical modules
// (src/geo/geo.utils.ts, src/utils/deviceInfo.ts) and are intentionally NOT
// re-exported from src/index.ts.