/**
 * Calculate spherical distance between two coordinates in meters using the Haversine formula
 */
export function calculateHaversineDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371e3; // Earth radius in meters
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const deltaPhi = ((lat2 - lat1) * Math.PI) / 180;
  const deltaLambda = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c * 10) / 10; // Rounded to 1 decimal place
}

/**
 * Validate whether a location is within a shop's geofence radius
 */
export function validateGeofence(
  userLat: number,
  userLng: number,
  shopLat: number,
  shopLng: number,
  geofenceRadius: number
): { isWithin: boolean; distance: number } {
  const distance = calculateHaversineDistance(userLat, userLng, shopLat, shopLng);
  return {
    isWithin: distance <= geofenceRadius,
    distance,
  };
}
