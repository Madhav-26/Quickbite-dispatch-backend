export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_OFFER_TIMEOUT'
  | 'TRANSIT_DELAY'
  | 'CANCELLED';

export interface AuthUser {
  id: string;
  role: Role;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
}

export interface Order {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  surge_multiplier: number;
  batched_with_order_id?: string | null;
  created_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface Rider {
  id: string;
  capacity: number;
  active_orders: number;
  lat: number | null;
  lng: number | null;
  speed_kmh: number;
  last_seen_at: number | null;
  online: boolean;
}

export interface Restaurant {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface Customer {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface DispatchOffer {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  score: number;
  distance_km: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

export interface OrderEvent {
  id: string;
  order_id: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: number;
}
