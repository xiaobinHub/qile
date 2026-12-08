export const PAGE_SIZE = 20
export const MAX_BORROW = 20

export type SessionStatus = {
  status: "unbound" | "connected" | "reconnect_required"
  configured: boolean
  canManageConnection: boolean
  bindingRevision: number
  maskedAccount?: string | null
  expiresAt?: string
  wechatUnbound?: boolean
}

export type Captcha = { challengeId: string; image: string; openid?: string; rememberedUsername?: string }
export type Category = { id: string; code: string; name: string; children: Category[] }
export type Library = { code: string; name: string; available?: boolean }
export type Sort = "new" | "hot"
export type FindQuery = { classno: string; keyword: string; sort: Sort }
export type SearchField = "all" | "title" | "author" | "isbn"
export type SearchQuery = { keyword: string; field: SearchField; libraryCodes: string[] }
export type PageQuery = { page: number; pageSize: number }
export type Pagination = PageQuery & { total: number; pages: number; hasNextPage: boolean }
export type Items<T> = { items: T[] }
export type Page<T> = Items<T> & { pagination: Pagination }

export type LoanKey = { barcode: string; loanDate: string; dueDate: string; renewCount: number }
export type Loan = {
  barcode: string
  title: string
  author: string
  volume: string
  cover: string
  loanDate: string | null
  dueDate: string | null
  renewCount: number | null
  status: "on_loan" | "renewed" | "overdue" | "unknown"
}
export type LoanList = Items<Loan> & { maxRenewBatch: number; maxReturnBatch: number }
export type LoanRenewal = {
  barcode: string
  state: "succeeded" | "failed" | "uncertain" | "not_submitted"
  message?: string
}
export type LoanRenewResult = Items<LoanRenewal> & { pendingTargets: { barcode: string }[] }

export type BookSummary = {
  recordId: string
  title: string
  author?: string
  publisher?: string
  year?: string
  isbn?: string
  cover?: string
  canLoanCount?: number | null
  catalogRef?: string
}
export type Book = BookSummary & {
  id?: string
  libCode: string
  place?: string
  classNo?: string
  subject?: string
  series?: string
  total?: number | null
  sourceQuery?: FindQuery & PageQuery
}
export type BookSelection = {
  book: BookSummary
  libraryCodes?: string[]
  sourceQuery?: FindQuery & PageQuery
  editions?: Book[]
}
export type Volume = {
  value: string
  label: string
  exclusiveKey?: string
  disabledReason?: string
}
export type Holding = { libraryCode: string; name: string; available: number; volumes: Volume[] }
export type BookDetail = {
  book?: Book
  description: string
  holdings: Holding[]
  warnings: string[]
}

export type CartKey = { recordId: string; libraryCode: string; volume: string }
export type CartEntry = {
  book: Book
  volume: string
  volumeLabel: string
  disabledReason?: string
}
export type MemberState = { favorites: string[]; cart: CartKey[] }
export type CartAction = CartKey & { catalogRef?: string }
export type CartAddResult = {
  state: MemberState
  added: CartKey[]
  alreadyPresent: CartKey[]
  conflicts?: { action: CartAction; existing: CartKey }[]
  notSubmitted?: CartKey[]
  failed?: { message: string; uncertain?: boolean }
}
export type FavoriteResult = { state?: MemberState; alreadyPresent?: boolean }
export type OperationResult = {
  state:
    | "prepared"
    | "dispatching"
    | "uncertain"
    | "failed"
    | "succeeded"
    | "partially_succeeded"
    | "cancelled"
  message?: string | null
  uncertain?: boolean
}

export type AddressInput = {
  name: string
  phone: string
  province: string
  city: string
  area: string
  town?: string
  detail: string
  isDefault: boolean
}
export type Address = AddressInput & { id: string }
export type Coupon = {
  id: string
  title: string
  libraryCode: string
  libraryName: string
  beginDate: string
  endDate: string
}
export type AvailableCoupon = Coupon & {
  stock: number
  claimed: number
  limit: number | null
  status: "eligible" | "sold_out" | "limit_reached" | "upcoming" | "expired" | "unknown"
}
export type MyCoupon = Coupon & {
  remaining: number
  status: "usable" | "used_up" | "upcoming" | "expired"
}
export type ReturnLibrary = {
  code: string
  name: string
  contactName: string
  contactPhone: string
  address: string
}
export type ReturnContext = Items<Loan & { publisher: string }> & {
  addresses: Address[]
  libraries: ReturnLibrary[]
}
export type PickupSlot = { startTime: string; endTime: string }
export type ReturnOptions = {
  address: Address
  library: ReturnLibrary
  days: { date: string; slots: PickupSlot[] }[]
  coupons: MyCoupon[]
  deliveryRevision: string
}
export type LoanReturnInput = {
  items: LoanKey[]
  addressId: string
  libraryCode: string
  couponId: string
  pickupStartTime: string
  pickupEndTime: string
  deliveryRevision: string
}
export type CouponLists = {
  available: AvailableCoupon[]
  mine: MyCoupon[]
  counts: { available: number; mine: number }
  claimEnabled: boolean
}
export type CheckoutContext = { cart: CartEntry[]; addresses: Address[]; coupons: MyCoupon[] }
export type Quote = {
  id: string
  expiresAt: string
  address: Address
  groups: {
    libraryCode: string
    libraryName: string
    items: CartEntry[]
    coupon: MyCoupon
    amount: 0
  }[]
  count: number
  amount: 0
}
export type Receipt = {
  id: string
  status: "processing" | "uncertain" | "submitted" | "rejected"
  cleanup: "pending" | "done"
  count: number
  amount: 0
  message: string
}
export type PrepareResult = { quote: Quote } | { receipt: Receipt }

export type OrderType = "1" | "2"
export type OrderStatus = "all" | "3" | "1" | "9" | "10"
export type OrderQuery = { type: OrderType; status: OrderStatus }
export type OrderedBook = BookSummary & { id: string; volume: string }
export type LibraryOrder = {
  id: string
  number: string
  type: OrderType
  status: string
  libraryCode: string
  libraryName: string
  createdAt: string
  amount: number | null
  waybill: string
  logisticsReference?: string
  books: OrderedBook[]
}
export type Logistics = {
  waybill: string
  carrier: string
  events: { time: string; title: string; description: string; status: string }[]
}
