const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimates remaining ETA in seconds based on rider position, order status, and speed.
 * Defaults to 25 km/h urban scooter speed if rider speed is 0 or unavailable.
 */
export function estimateEtaSeconds(params: {
  status: string;
  riderLat: number | null;
  riderLng: number | null;
  riderSpeedKmh?: number;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
}): number | null {
  const { status, riderLat, riderLng, riderSpeedKmh, pickupLat, pickupLng, dropoffLat, dropoffLng } = params;

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return 0;
  }

  const effectiveSpeed = riderSpeedKmh && riderSpeedKmh > 5 ? Math.min(riderSpeedKmh, 60) : 25;

  if (riderLat === null || riderLng === null) {
    // Fallback before rider is assigned: restaurant -> dropoff + 4 min dispatch buffer
    const distKm = haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng);
    const travelSeconds = (distKm / effectiveSpeed) * 3600;
    const prepBuffer = status === 'PLACED' ? 600 : status === 'ACCEPTED' ? 420 : 240;
    return Math.round(travelSeconds + prepBuffer);
  }

  if (status === 'PICKED_UP') {
    const remainingKm = haversineKm(riderLat, riderLng, dropoffLat, dropoffLng);
    return Math.max(30, Math.round((remainingKm / effectiveSpeed) * 3600));
  }

  // Rider is heading to restaurant (READY) then to customer
  const toPickupKm = haversineKm(riderLat, riderLng, pickupLat, pickupLng);
  const toDropoffKm = haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng);
  const handoverBufferSec = 90;
  return Math.max(
    60,
    Math.round(((toPickupKm + toDropoffKm) / effectiveSpeed) * 3600 + handoverBufferSec)
  );
}
