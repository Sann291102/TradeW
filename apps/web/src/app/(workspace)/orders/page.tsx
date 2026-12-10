import { redirect } from 'next/navigation';

/**
 * Orders was never its own workspace — it was `/portfolio` opened on its
 * Orders section, a convenience route added so the sidebar could offer a
 * one-click entry. The sidebar entry went on 2026-12-10 and the page went
 * with it, at the owner's request.
 *
 * NOTHING ABOUT THE ORDER BOOK CHANGED. It is still there, still reading
 * `/sim/orders`, still one click away: Portfolio → Orders. There was never a
 * second orders table to lose, which is exactly why this route can collapse
 * into a redirect without a feature going with it.
 */
export default function OrdersPage() {
  redirect('/portfolio');
}
