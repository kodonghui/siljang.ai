// Generated from api/openapi.yaml by gen-owner-order-schemas.py.
export type Order = {
  orderId: string;
  orderNo: string;
  kind: "standard" | "custom";
  status:
    | "requested"
    | "awaiting_payment"
    | "payment_overdue"
    | "confirmed"
    | "received"
    | "no_pickup"
    | "rejected"
    | "cancelled";
  version: number;
  pickupAt: string;
  pickupDay: string;
  amount: number;
  requestedAt: string;
  acceptedAt: string | null;
  confirmedAt: string | null;
  rejectedAt: string | null;
  rejectReason: string | null;
  cancelledAt: string | null;
  cancelKind: "customer" | "shop" | "no_payment" | "no_answer" | null;
  cancelReason: string | null;
  remakeOf: OrderRef | null;
  consultationId: string;
  details: OrderDetailsVersion[];
  referencePhotos: { url: string }[];
  quote: QuoteView | null;
  day: { capacity: number; held: number; remaining: number; full: boolean };
  paymentRequests: PaymentRequest[];
  payments: Payment[];
  refunds: RefundSummary[];
  changeRequests: ChangeRequestSummary[];
  production: Production | null;
  issueReports: IssueReportSummary[];
  revision: string;
};
export type OrderRef = { orderId: string; orderNo: string };
export type OrderDetailsVersion = {
  version: number;
  source: "request" | "owner_amount_change" | "change_request" | "remake";
  createdAt: string;
  pickupAt: string;
  courierPickup: boolean;
  size: { optionId: string; name: string } | null;
  flavor: { optionId: string; name: string } | null;
  designOption: { optionId: string; name: string } | null;
  design: { designId: string; name: string } | null;
  extras: { optionId: string; name: string }[];
  designNotes: string | null;
  lettering: string | null;
  colors: string | null;
  allergyAnswer: string | null;
  allergyConsent: "agreed" | "declined" | "not_required";
  excludedIngredients: string | null;
  customerName: string | null;
  customerPhone: string | null;
  amount: number;
  amountChangeReason: string | null;
};
export type QuoteView = {
  priceListVersion: number;
  operatingRulesVersion: number;
  orderKind: "standard" | "custom";
  displayKind: "fixed" | "from" | "range";
  amount: number;
  amountMax: number | null;
  basis: {
    lines: { group: "size" | "flavor" | "design" | "extra"; name: string; amount: number }[];
    surcharges: { optionA: string; optionB: string; amount: number }[];
  };
  validUntil: string;
  quotedAt: string;
};
export type PaymentRequest = {
  paymentRequestId: string;
  order: OrderRef;
  kind: "first" | "reissue" | "difference";
  status: "open" | "claimed" | "mismatch" | "paid" | "expired" | "closed";
  amount: number;
  requestedQuote: { displayKind: "fixed" | "from" | "range"; amount: number; amountMax: number | null } | null;
  needsAmountConfirm: boolean;
  amountConfirmedAt: string | null;
  amountDeclinedAt: string | null;
  issuedAt: string;
  deliveredAt: string | null;
  dueAt: string;
  dueCapAt: string;
  claimedAt: string | null;
  claimRejectedAt: string | null;
  depositorName: string | null;
  mismatchAmount: number | null;
  arrivedAmount: number | null;
  arrivedAt: string | null;
  paidAt: string | null;
  expiredAt: string | null;
  closedAt: string | null;
  closeReason: "superseded" | "order_cancelled" | "change_closed" | null;
  revision: string;
};
export type Payment = {
  paymentId: string;
  paymentRequestId: string;
  amount: number;
  resolution: "exact" | "shortfall_paid" | "excess_returned";
  confirmedAt: string;
  voidedAt: string | null;
  voidReason: string | null;
};
export type RefundSummary = {
  refundId: string;
  cause: "customer_cancel" | "shop_cancel" | "change_reduced" | "compensation" | "paid_after_cancel" | "over_received";
  decision: "full" | "partial" | "none";
  amount: number;
  decidedAt: string;
  sentAt: string | null;
};
export type ChangeRequestSummary = {
  changeRequestId: string;
  status:
    | "requested"
    | "awaiting_difference"
    | "applied"
    | "rejected"
    | "closed_no_difference"
    | "closed_by_cancel"
    | "closed_no_answer";
  baseVersion: number;
  createdAt: string;
};
export type Production = {
  productionId: string;
  needsCustomMaterial: boolean;
  customMaterialOrderedAt: string | null;
  productionStartedAt: string | null;
  completedAt: string | null;
  completionPhotos: { url: string; consent: "consented" | "not_consented" | "withdrawn" }[];
  changedAfterStart: boolean;
  handedOverAt: string | null;
  handoverKind: "pickup" | "courier" | null;
  noPickupAt: string | null;
  discardedAt: string | null;
  undoableUntil: string | null;
  revision: string;
};
export type IssueReportSummary = {
  issueReportId: string;
  status: "reported" | "decided" | "closed";
  late: boolean;
  reportedAt: string;
};
export type OrderCommandResult = { outcome: "done" | "unchanged"; order: Order; paymentRequest: PaymentRequest | null };
