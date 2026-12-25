import { store } from '../store/dataStore';
import { DelayReason, Order } from '../types';
import { AppError } from '../utils/errors';
import { estimateEtaSeconds, haversineKm } from '../utils/geo';

export interface ToolCallTrace {
  tool: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

// --- Grounded Tools (never invent status) ---

function toolGetOrderStatus(order: Order) {
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    assigned_rider_id: order.assigned_rider_id,
    created_at: new Date(order.created_at).toISOString(),
    accepted_at: order.accepted_at ? new Date(order.accepted_at).toISOString() : null,
    ready_at: order.ready_at ? new Date(order.ready_at).toISOString() : null,
    picked_up_at: order.picked_up_at ? new Date(order.picked_up_at).toISOString() : null,
    delivered_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
  };
}

function toolGetRiderAndEta(order: Order) {
  const rider = order.assigned_rider_id ? store.riders.get(order.assigned_rider_id) : undefined;
  const etaSeconds = estimateEtaSeconds({
    status: order.status,
    riderLat: rider?.lat ?? null,
    riderLng: rider?.lng ?? null,
    riderSpeedKmh: rider?.speed_kmh,
    pickupLat: order.pickup_lat,
    pickupLng: order.pickup_lng,
    dropoffLat: order.dropoff_lat,
    dropoffLng: order.dropoff_lng,
  });

  const distanceToDropoffKm =
    rider && rider.lat !== null && rider.lng !== null
      ? Number(haversineKm(rider.lat, rider.lng, order.dropoff_lat, order.dropoff_lng).toFixed(2))
      : null;

  return {
    rider_assigned: Boolean(rider),
    rider_id: rider?.id ?? null,
    rider_online: rider ? store.isRiderOnline(rider) : false,
    rider_location:
      rider && rider.lat !== null && rider.lng !== null
        ? { lat: rider.lat, lng: rider.lng, speed_kmh: rider.speed_kmh }
        : null,
    distance_to_customer_km: distanceToDropoffKm,
    eta_seconds: etaSeconds,
    eta_minutes: etaSeconds !== null ? Math.ceil(etaSeconds / 60) : null,
  };
}

function toolClassifyDelayReason(order: Order): {
  reason: DelayReason;
  details: string;
  elapsed_minutes: number;
} {
  const now = Date.now();
  const elapsedMin = Math.round((now - order.created_at) / 60000);
  const events = store.orderEvents.get(order.id) || [];

  let reason: DelayReason = 'ON_TIME';
  let details = 'Order is progressing within expected SLA.';

  if (order.status === 'CANCELLED') {
    reason = 'CANCELLED';
    details = 'Order was cancelled.';
  } else if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    reason = 'PAYMENT_PENDING';
    details = 'Waiting for payment confirmation webhook before restaurant can accept.';
  } else if (order.status === 'ACCEPTED' && order.accepted_at && now - order.accepted_at > 15 * 60000) {
    reason = 'PREP_DELAY';
    details = `Restaurant has been preparing the order for ${Math.round((now - order.accepted_at) / 60000)} minutes.`;
  } else if (order.status === 'READY' && !order.assigned_rider_id) {
    const hadTimeout = events.some((e) => e.type === 'OFFER_TIMEOUT');
    const hadNoRider = events.some((e) => e.type === 'DISPATCH_NO_RIDER');
    if (hadTimeout) {
      reason = 'RIDER_OFFER_TIMEOUT';
      details = 'One or more riders did not accept the dispatch offer within 30 seconds; re-dispatching.';
    } else if (hadNoRider || (order.ready_at && now - order.ready_at > 2 * 60000)) {
      reason = 'NO_RIDER_AVAILABLE';
      details = 'No available riders within dispatch radius yet; queue is retrying.';
    }
  } else if (order.status === 'PICKED_UP' && order.picked_up_at && now - order.picked_up_at > 25 * 60000) {
    reason = 'TRANSIT_DELAY';
    details = `Order has been in transit for ${Math.round((now - order.picked_up_at) / 60000)} minutes.`;
  }

  store.delayClassifications.set(order.id, {
    reason,
    classified_at: now,
    details,
  });

  return { reason, details, elapsed_minutes: elapsedMin };
}

export async function answerSupportQuestion(params: {
  orderId: string;
  question: string;
  requesterId: string;
  requesterRole: string;
}): Promise<{
  order_id: string;
  status: string;
  delay_reason: DelayReason;
  answer: string;
  tool_calls: ToolCallTrace[];
}> {
  const order = store.orders.get(params.orderId);
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${params.orderId}' not found`);
  }

  if (
    params.requesterRole !== 'admin' &&
    order.customer_id !== params.requesterId &&
    order.restaurant_id !== params.requesterId &&
    order.assigned_rider_id !== params.requesterId
  ) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  // Execute grounded tool calls
  const orderData = toolGetOrderStatus(order);
  const riderEta = toolGetRiderAndEta(order);
  const delayInfo = toolClassifyDelayReason(order);

  const toolCalls: ToolCallTrace[] = [
    { tool: 'get_order_status', input: { order_id: order.id }, output: orderData },
    { tool: 'get_rider_and_eta', input: { order_id: order.id }, output: riderEta },
    { tool: 'classify_delay_reason', input: { order_id: order.id }, output: delayInfo },
  ];

  const q = params.question.toLowerCase();
  const parts: string[] = [];

  parts.push(`Your order ${order.id} is currently in status ${order.status} (payment: ${order.payment_status}).`);

  if (order.status === 'DELIVERED') {
    parts.push(`It was delivered at ${orderData.delivered_at}.`);
  } else if (order.status === 'CANCELLED') {
    parts.push('This order has been cancelled.');
  } else if (riderEta.rider_assigned) {
    const distText =
      riderEta.distance_to_customer_km !== null
        ? ` (${riderEta.distance_to_customer_km} km away)`
        : '';
    parts.push(
      `Rider ${riderEta.rider_id} is assigned${distText}, with an estimated arrival in ~${riderEta.eta_minutes} minute(s).`
    );
  } else {
    parts.push(
      `No rider is assigned yet. Estimated total time remaining is ~${riderEta.eta_minutes} minute(s).`
    );
  }

  if (q.includes('late') || q.includes('delay') || q.includes('why') || delayInfo.reason !== 'ON_TIME') {
    parts.push(`Delay classification: ${delayInfo.reason} — ${delayInfo.details}`);
  }

  return {
    order_id: order.id,
    status: order.status,
    delay_reason: delayInfo.reason,
    answer: parts.join(' '),
    tool_calls: toolCalls,
  };
}
