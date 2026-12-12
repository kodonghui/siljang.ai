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
  paymentRequestId?: string | null;
  changeRequestId?: string | null;
  cancelledOrderId?: string | null;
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
export type ShopCancelInput = { baseRevision: string; reason: string };
export type ShopCancelResult = { outcome: "done" | "unchanged"; order: Order; refundPreview: RefundPreview | null };
export type RefundPreview = {
  order: OrderRef;
  revision?: string;
  cause: "customer_cancel" | "shop_cancel" | "change_reduced" | "compensation" | "paid_after_cancel" | "over_received";
  receivedAmount: number;
  confirmedAmount: number;
  unconfirmedAmount: number;
  refundedAmount: number;
  calculatedAmount: number;
  minAmount: number;
  maxAmount: number;
  basis: RefundBasis;
};
export type RefundBasis = {
  operatingRulesVersion: number;
  clauseTitles: string[];
  cancelledAt: string | null;
  customMaterialOrderedAt: string | null;
  productionStartedAt: string | null;
  tierRefundPct: number | null;
  preProductionRefundPct: number | null;
  pickupBasisAt: string | null;
  cancellationFeeKrw: number;
  receivedAmount: number;
  excludedAmount: number;
  remakeOrder: OrderRef | null;
};
export type PaymentRequestList = { items: PaymentRequest[]; nextCursor: string | null };
export type ReconciliationInput = {
  baseRevision: string;
  result: "received" | "not_received" | "mismatch" | "resolved" | "arrived" | "void" | "close_change";
  mismatchAmount?: number;
  arrivedAmount?: number;
  voidReason?: string;
  resolution?: "shortfall_paid" | "excess_returned";
};
export type ReconciliationResult = {
  outcome: "done" | "unchanged" | "paid_after_cancel";
  paymentRequest: PaymentRequest;
  payment: Payment | null;
  order: Order;
  changeRequest: ChangeRequest | null;
};
export type ChangeRequest = {
  changeRequestId: string;
  order: OrderRef;
  baseVersion: number;
  orderVersion: number;
  orderAmount: number;
  baseDetails: ChangeBaseDetails;
  isRemake: boolean;
  changes: ChangeSet;
  newPickupAt: string | null;
  needsOwnerDay: boolean;
  status:
    | "requested"
    | "awaiting_difference"
    | "applied"
    | "rejected"
    | "closed_no_difference"
    | "closed_by_cancel"
    | "closed_no_answer";
  amountDelta: number | null;
  rejectReason: string | null;
  changeDeadlineAt: string;
  decidedAt: string | null;
  appliedVersion: number | null;
  appliedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  differencePayment: PaymentRequest | null;
  revision: string;
};
export type ChangeBaseDetails = {
  size: string | null;
  flavor: string | null;
  design: string | null;
  extras: string[];
  designNotes: string | null;
  lettering: string | null;
  colors: string | null;
  pickupAt: string;
  courierPickup: boolean;
};
export type ChangeSet = {
  size?: string;
  flavor?: string;
  design?: string;
  extras?: string[];
  designNotes?: string;
  lettering?: string;
  colors?: string;
  pickupAt?: string;
  courierPickup?: boolean;
};
export type RefundInput = {
  baseRevision: string;
  cause: "customer_cancel" | "shop_cancel" | "change_reduced" | "paid_after_cancel" | "over_received";
  changeRequestId?: string;
  paymentRequestId?: string;
  decision: "full" | "partial" | "none";
  amount: number;
  overrideReason?: string;
};
export type Refund = {
  refundId: string;
  order: OrderRef;
  cause: "customer_cancel" | "shop_cancel" | "change_reduced" | "compensation" | "paid_after_cancel" | "over_received";
  decision: "full" | "partial" | "none";
  amount: number;
  calculatedAmount: number;
  basis: RefundBasis;
  overrideReason: string | null;
  method: "bank_transfer" | "card_cancel" | null;
  refundAccount: { bankName: string | null; accountNumber: string; holderName: string | null } | null;
  decidedAt: string;
  sentAt: string | null;
  revision: string;
};
export type RefundResult = {
  outcome: "done" | "unchanged";
  refund: Refund;
  customerNotice: "sent" | "deferred" | "none";
};
export type RefundSentInput = {
  baseRevision: string;
  method: "bank_transfer" | "card_cancel";
  refundAccount?: { bankName: string; accountNumber: string; holderName: string } | null;
};
export type ChangeDecisionInput = {
  baseRevision: string;
  decision: "accept" | "reject";
  amountDirection?: "same" | "up" | "down";
  amountDifference?: number;
  rejectReason?: string;
  confirm?: ("overbooking" | "closed_day")[];
};
export type ChangeDecisionResult = {
  outcome: "done" | "unchanged";
  changeRequest: ChangeRequest;
  order: Order;
  paymentRequest: PaymentRequest | null;
};
export type ProductionDay = {
  day: string;
  items: {
    order: OrderRef;
    status: "confirmed" | "received" | "no_pickup";
    pickupAt: string;
    courierPickup: boolean;
    isRemake: boolean;
    summary: {
      size: string | null;
      flavor: string | null;
      designOption: string | null;
      design: string | null;
      lettering: string | null;
      colors: string | null;
      designNotes: string | null;
      extras: string[];
      allergyAnswer: string | null;
      allergyConsent: "agreed" | "declined" | "not_required";
      excludedIngredients: string | null;
      referencePhotoCount: number;
    };
    production: Production;
  }[];
};
export type ProductionResult = {
  outcome: "done" | "unchanged";
  production: Production;
  completionPhotoNotice: "sent" | "deferred" | "not_sent" | null;
};
export type ProductionMarkInput = {
  baseRevision: string;
  mark: "custom_material_ordered" | "production_started" | "completed";
  photoUploadIds?: string[];
};
export type HandoverInput = { baseRevision: string; kind: "pickup" | "courier"; confirm?: "not_pickup_day"[] };
export type IssueReport = {
  issueReportId: string;
  order: OrderRef;
  originalOrder: OrderRef | null;
  orderVersion: number;
  paidAmount: number;
  refundableAmount: number;
  late: boolean;
  status: "reported" | "decided" | "closed";
  description: string | null;
  healthConcern: boolean;
  photos: { url: string }[];
  firstReport: { issueReportId: string; status: "reported" | "decided" | "closed" } | null;
  followUps: { issueReportId: string; reportedAt: string }[];
  problemKind: "spoiled" | "foreign_matter" | "other" | null;
  compensation: "remake" | "partial_refund" | "full_refund" | "other_compensation" | "none" | null;
  noCompensationReason: string | null;
  otherCompensationNote: string | null;
  otherCompensationAmount: number | null;
  decidedAt: string | null;
  remakeOrder: OrderRef | null;
  refund: RefundSummary | null;
  closedAt: string | null;
  reportedBy: "orderer" | "owner_from_handoff";
  handoff: { handoffId: string; createdAt: string } | null;
  reportedAt: string;
  revision: string;
};
export type CompensationInput = {
  baseRevision: string;
  problemKind: "spoiled" | "foreign_matter" | "other";
  compensation: "remake" | "partial_refund" | "full_refund" | "other_compensation" | "none";
  remakePickupAt?: string;
  refundAmount?: number;
  noCompensationReason?: string;
  otherCompensationNote?: string;
  otherCompensationAmount?: number;
  confirm?: ("closed_day" | "overbooking" | "no_compensation_standard")[];
};
export type Handoff = {
  handoffId: string;
  consultationId: string;
  reason:
    | "edibility"
    | "cannot_answer"
    | "closed_day"
    | "legal_medical"
    | "customer_request"
    | "other_user"
    | "pre_receipt_issue"
    | "ai_failure"
    | "ai_cost_limit"
    | "callback_timeout"
    | "masking_failed"
    | "empty_answer"
    | "clause_missing"
    | "order_limit";
  status: "open" | "answered" | "closed_no_answer";
  requestedDay: string | null;
  order: OrderRef | null;
  customerLines: CustomerLine[];
  omittedQuestionCount?: number;
  waitStatus?: "waiting" | "late" | "answered" | "closed_no_answer" | null;
  waitDueAt?: string | null;
  customerChannelFriend: boolean;
  answerText: string | null;
  dayDecision: "accepted" | "declined" | null;
  dayAcceptExpiresAt: string | null;
  dayUsedOrder: OrderRef | null;
  limitDecision: "accepted" | "declined" | null;
  limitAcceptExpiresAt: string | null;
  limitUsedOrder: OrderRef | null;
  awaitingPaymentOrders: OrderRef[];
  issueReport: IssueReportSummary | null;
  answeredAt: string | null;
  closedAt: string | null;
  createdAt: string;
  revision: string;
};
export type CustomerLine = {
  at: string;
  text: string | null;
  photos: { url: string }[];
  reason:
    | "edibility"
    | "cannot_answer"
    | "closed_day"
    | "legal_medical"
    | "customer_request"
    | "other_user"
    | "pre_receipt_issue"
    | "ai_failure"
    | "ai_cost_limit"
    | "callback_timeout"
    | "masking_failed"
    | "empty_answer"
    | "clause_missing"
    | "order_limit";
  order: OrderRef | null;
};
export type HandoffAnswerInput = {
  baseRevision: string;
  text?: string;
  dayDecision?: "accepted" | "declined";
  limitDecision?: "accepted" | "declined";
};
export type IssueFromHandoffInput = { baseRevision: string; description: string };
export type Portfolio = {
  items: PortfolioItem[];
  candidates: {
    source: "review_photo" | "completion_photo";
    photoId: string;
    url: string;
    order: OrderRef | null;
    consent: "consented" | "not_consented" | "withdrawn";
  }[];
};
export type PortfolioItem = {
  portfolioItemId: string;
  source: "review_photo" | "completion_photo";
  photoId: string;
  url: string;
  publishedAt: string;
};
export type PortfolioInput = { source: "review_photo" | "completion_photo"; photoId: string };
export type PortfolioResult = { outcome: "done" | "unchanged"; item: PortfolioItem };
export type ReviewList = { items: Review[]; nextCursor: string | null };
export type Review = {
  reviewId: string;
  order: OrderRef;
  version: number;
  body: string;
  createdAt: string;
  photos: {
    photoId: string;
    url: string;
    consent: "consented" | "not_consented" | "withdrawn";
    inPortfolio: boolean;
  }[];
};
