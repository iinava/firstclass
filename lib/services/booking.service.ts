import "server-only"
import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lte, or, sql } from "drizzle-orm"
import { differenceInCalendarDays, parseISO } from "date-fns"
import { db, type Tx } from "@/db/drizzle"
import {
  bookingDays,
  bookingPax,
  bookings,
  type Booking,
  type BookingDay,
} from "@/db/schemas/booking.schema"
import { customers } from "@/db/schemas/customer.schema"
import { expenses, receipts } from "@/db/schemas/accounts.schema"
import { itineraryDays } from "@/db/schemas/itinerary.schema"
import { suppliers } from "@/db/schemas/supplier.schema"
import { tripCostItems, type TripCostItem } from "@/db/schemas/trip-cost.schema"
import { users } from "@/db/schemas/user.schema"
import { vehicles } from "@/db/schemas/vehicle.schema"
import type { ItineraryDocumentData } from "@/components/print/itinerary-document"
import { marginPercent, profit } from "@/lib/money"
import { getItineraryDetail } from "@/lib/services/itinerary.service"
import {
  PICKER_LIMIT,
  type PaginatedResult,
  type PickerQuery,
} from "@/validations/common.validation"
import type { BookingListParams } from "@/validations/booking.validation"
import type { PdfGuest } from "@/validations/pdf.validation"

const alive = isNull(bookings.deletedAt)

const SORTABLE = {
  code: bookings.code,
  startDate: bookings.startDate,
  grandTotal: bookings.grandTotal,
  status: bookings.status,
  createdAt: bookings.createdAt,
} as const

export interface BookingListRow {
  id: string
  code: string
  title: string
  itineraryId: string | null
  destination: string | null
  startDate: string
  endDate: string
  adults: number
  children: number
  infants: number
  status: Booking["status"]
  grandTotal: number
  customerId: string
  customerName: string
  customerPhone: string
  assigneeName: string | null
  /** Live money position, computed rather than stored so it can never drift. */
  received: number
  balance: number
  costTotal: number
  profit: number
}

const listSelection = {
  id: bookings.id,
  code: bookings.code,
  title: bookings.title,
  itineraryId: bookings.itineraryId,
  destination: bookings.destination,
  startDate: bookings.startDate,
  endDate: bookings.endDate,
  adults: bookings.adults,
  children: bookings.children,
  infants: bookings.infants,
  status: bookings.status,
  grandTotal: bookings.grandTotal,
  customerId: bookings.customerId,
  customerName: customers.name,
  customerPhone: customers.phone,
  assigneeName: sql<string | null>`coalesce(${users.name}, ${users.username})`,
  received: sql<number>`coalesce((
    select sum(${receipts.amount}) from ${receipts}
    where ${receipts.bookingId} = "bookings"."id" and ${receipts.voidedAt} is null
  ), 0)::bigint`,
  costTotal: sql<number>`coalesce((
    select sum(${tripCostItems.costAmount}) from ${tripCostItems}
    where ${tripCostItems.bookingId} = "bookings"."id"
      and ${tripCostItems.deletedAt} is null
      and ${tripCostItems.status} <> 'cancelled'
  ), 0)::bigint + coalesce((
    select sum(${expenses.amount}) from ${expenses}
    where ${expenses.bookingId} = "bookings"."id" and ${expenses.deletedAt} is null
  ), 0)::bigint`,
}

function decorate(row: Record<string, unknown>): BookingListRow {
  const grandTotal = Number(row.grandTotal ?? 0)
  const received = Number(row.received ?? 0)
  const costTotal = Number(row.costTotal ?? 0)
  return {
    ...(row as unknown as BookingListRow),
    grandTotal,
    received,
    costTotal,
    balance: grandTotal - received,
    profit: grandTotal - costTotal,
  }
}

export async function listBookings(
  params: BookingListParams,
  restrictToUserId?: string | null
): Promise<PaginatedResult<BookingListRow>> {
  const { page, pageSize, search, sortBy, sortDir, status, customerId, assignedTo, from, to } =
    params

  const filters = [alive]
  if (search) {
    const term = `%${search}%`
    filters.push(
      or(
        ilike(bookings.code, term),
        ilike(bookings.title, term),
        ilike(bookings.destination, term),
        ilike(customers.name, term),
        ilike(customers.phone, term)
      )!
    )
  }
  if (status) filters.push(eq(bookings.status, status))
  if (customerId) filters.push(eq(bookings.customerId, customerId))
  if (assignedTo) filters.push(eq(bookings.assignedTo, assignedTo))
  if (from) filters.push(gte(bookings.startDate, from))
  if (to) filters.push(lte(bookings.startDate, to))
  if (restrictToUserId) filters.push(eq(bookings.assignedTo, restrictToUserId))

  const where = and(...filters)
  const column = SORTABLE[sortBy as keyof typeof SORTABLE] ?? bookings.startDate
  const order = sortDir === "asc" ? asc(column) : desc(column)

  const rowsPromise = db
    .select(listSelection)
    .from(bookings)
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .leftJoin(users, eq(users.id, bookings.assignedTo))
    .where(where)
    .orderBy(order)
    .limit(pageSize)
    .offset((page - 1) * pageSize)

  const totalPromise = db
    .select({ value: count() })
    .from(bookings)
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .where(where)

  const [rows, [{ value: total }]] = await Promise.all([rowsPromise, totalPromise])

  return {
    rows: rows.map(decorate),
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  }
}

export async function getBooking(id: string): Promise<BookingListRow | null> {
  const [row] = await db
    .select(listSelection)
    .from(bookings)
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .leftJoin(users, eq(users.id, bookings.assignedTo))
    .where(and(eq(bookings.id, id), alive))
    .limit(1)
  return row ? decorate(row) : null
}

/**
 * Zeroes every amount on a trip, for roles without `booking:view_money`. Done
 * on the server so the figures never reach the browser, not just the screen.
 */
export function withoutMoney(row: BookingListRow): BookingListRow {
  return { ...row, grandTotal: 0, received: 0, balance: 0, costTotal: 0, profit: 0 }
}

export async function listBookingsWithoutMoney(
  params: BookingListParams,
  restrictToUserId?: string | null
): Promise<PaginatedResult<BookingListRow>> {
  // Sorting by value would still reveal which trips are worth more.
  const sortBy = params.sortBy === "grandTotal" ? "startDate" : params.sortBy
  const result = await listBookings({ ...params, sortBy }, restrictToUserId)
  return { ...result, rows: result.rows.map(withoutMoney) }
}

export async function getBookingRaw(
  id: string,
  client: Tx | typeof db = db
): Promise<Booking | null> {
  const [row] = await client
    .select()
    .from(bookings)
    .where(and(eq(bookings.id, id), alive))
    .limit(1)
  return row ?? null
}

export async function getBookingOptions({ search, ids }: PickerQuery) {
  return db
    .select({
      id: bookings.id,
      code: bookings.code,
      title: bookings.title,
      customerName: customers.name,
    })
    .from(bookings)
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .where(
      ids?.length
        ? inArray(bookings.id, ids)
        : and(
            alive,
            search
              ? or(
                  ilike(bookings.code, `%${search}%`),
                  ilike(bookings.title, `%${search}%`),
                  ilike(customers.name, `%${search}%`)
                )
              : undefined
          )
    )
    .orderBy(desc(bookings.startDate))
    .limit(PICKER_LIMIT)
}

export async function createBooking(
  values: typeof bookings.$inferInsert
): Promise<Booking> {
  const [row] = await db.insert(bookings).values(values).returning()
  return row
}

export async function updateBooking(
  id: string,
  values: Partial<typeof bookings.$inferInsert>
): Promise<Booking | null> {
  const [row] = await db
    .update(bookings)
    .set(values)
    .where(and(eq(bookings.id, id), alive))
    .returning()
  return row ?? null
}

export async function softDeleteBooking(id: string): Promise<void> {
  await db
    .update(bookings)
    .set({ deletedAt: new Date() })
    .where(and(eq(bookings.id, id), alive))
}

// ------------------------------------------------------------------ costing

export interface TripCostRow extends TripCostItem {
  supplierName: string | null
  vehicleReg: string | null
}

export async function listTripCosts(bookingId: string): Promise<TripCostRow[]> {
  const rows = await db
    .select({
      id: tripCostItems.id,
      bookingId: tripCostItems.bookingId,
      category: tripCostItems.category,
      supplierId: tripCostItems.supplierId,
      vehicleId: tripCostItems.vehicleId,
      description: tripCostItems.description,
      serviceDate: tripCostItems.serviceDate,
      quantity: tripCostItems.quantity,
      unitCost: tripCostItems.unitCost,
      costAmount: tripCostItems.costAmount,
      sellAmount: tripCostItems.sellAmount,
      status: tripCostItems.status,
      paymentStatus: tripCostItems.paymentStatus,
      paidAmount: tripCostItems.paidAmount,
      confirmationNo: tripCostItems.confirmationNo,
      notes: tripCostItems.notes,
      createdBy: tripCostItems.createdBy,
      createdAt: tripCostItems.createdAt,
      updatedAt: tripCostItems.updatedAt,
      deletedAt: tripCostItems.deletedAt,
      supplierName: suppliers.name,
      vehicleReg: vehicles.regNumber,
    })
    .from(tripCostItems)
    .leftJoin(suppliers, eq(suppliers.id, tripCostItems.supplierId))
    .leftJoin(vehicles, eq(vehicles.id, tripCostItems.vehicleId))
    .where(and(eq(tripCostItems.bookingId, bookingId), isNull(tripCostItems.deletedAt)))
    .orderBy(asc(tripCostItems.serviceDate), asc(tripCostItems.createdAt))

  return rows as TripCostRow[]
}

export async function createTripCost(
  values: typeof tripCostItems.$inferInsert
): Promise<TripCostItem> {
  const [row] = await db.insert(tripCostItems).values(values).returning()
  return row
}

export async function updateTripCost(
  id: string,
  values: Partial<typeof tripCostItems.$inferInsert>
): Promise<TripCostItem | null> {
  const [row] = await db
    .update(tripCostItems)
    .set(values)
    .where(and(eq(tripCostItems.id, id), isNull(tripCostItems.deletedAt)))
    .returning()
  return row ?? null
}

export async function getTripCost(id: string): Promise<TripCostItem | null> {
  const [row] = await db
    .select()
    .from(tripCostItems)
    .where(and(eq(tripCostItems.id, id), isNull(tripCostItems.deletedAt)))
    .limit(1)
  return row ?? null
}

export async function softDeleteTripCost(id: string): Promise<void> {
  await db
    .update(tripCostItems)
    .set({ deletedAt: new Date() })
    .where(eq(tripCostItems.id, id))
}

/** The per-trip P&L panel: revenue, cost by category, received, balance. */
export async function getBookingLedger(bookingId: string, client: Tx | typeof db = db) {
  const [costByCategory, [totals], [receiptRow]] = await Promise.all([
    client
      .select({
        category: tripCostItems.category,
        cost: sql<number>`coalesce(sum(${tripCostItems.costAmount}), 0)::bigint`,
        sell: sql<number>`coalesce(sum(${tripCostItems.sellAmount}), 0)::bigint`,
      })
      .from(tripCostItems)
      .where(
        and(
          eq(tripCostItems.bookingId, bookingId),
          isNull(tripCostItems.deletedAt),
          sql`${tripCostItems.status} <> 'cancelled'`
        )
      )
      .groupBy(tripCostItems.category),

    client
      .select({
        costTotal: sql<number>`coalesce(sum(${tripCostItems.costAmount}), 0)::bigint`,
        paidToSuppliers: sql<number>`coalesce(sum(${tripCostItems.paidAmount}), 0)::bigint`,
      })
      .from(tripCostItems)
      .where(
        and(
          eq(tripCostItems.bookingId, bookingId),
          isNull(tripCostItems.deletedAt),
          sql`${tripCostItems.status} <> 'cancelled'`
        )
      ),

    client
      .select({
        received: sql<number>`coalesce(sum(${receipts.amount}), 0)::bigint`,
        advance: sql<number>`coalesce(sum(${receipts.amount}) filter (where ${receipts.isAdvance}), 0)::bigint`,
      })
      .from(receipts)
      .where(and(eq(receipts.bookingId, bookingId), isNull(receipts.voidedAt))),
  ])

  const [expenseRow] = await client
    .select({
      total: sql<number>`coalesce(sum(${expenses.amount}), 0)::bigint`,
    })
    .from(expenses)
    .where(and(eq(expenses.bookingId, bookingId), isNull(expenses.deletedAt)))

  const booking = await getBookingRaw(bookingId, client)

  // Add-on cost lines carry their own `sellAmount` (an excursion billed on top
  // of the package price) — without folding it in, every priced add-on drags
  // profit down without ever showing up as revenue.
  const addOnRevenue = costByCategory.reduce((sum, row) => sum + Number(row.sell), 0)
  // A cancelled trip's revenue is whatever was actually retained, not the
  // full quoted price — otherwise "Balance due" keeps demanding money for a
  // trip that never happened.
  const revenue =
    booking?.status === "cancelled"
      ? Number(booking.cancellationCharge ?? 0)
      : Number(booking?.grandTotal ?? 0) + addOnRevenue
  const supplierCost = Number(totals?.costTotal ?? 0)
  const directExpense = Number(expenseRow?.total ?? 0)
  const cost = supplierCost + directExpense
  const received = Number(receiptRow?.received ?? 0)

  return {
    revenue,
    supplierCost,
    directExpense,
    cost,
    profit: profit(revenue, cost),
    margin: marginPercent(revenue, cost),
    received,
    advance: Number(receiptRow?.advance ?? 0),
    balance: revenue - received,
    paidToSuppliers: Number(totals?.paidToSuppliers ?? 0),
    supplierOutstanding: supplierCost - Number(totals?.paidToSuppliers ?? 0),
    costByCategory: costByCategory.map((r) => ({
      category: r.category,
      cost: Number(r.cost),
      sell: Number(r.sell),
    })),
  }
}

// ------------------------------------------------------------------ pax list

export async function listPax(bookingId: string) {
  return db
    .select()
    .from(bookingPax)
    .where(eq(bookingPax.bookingId, bookingId))
    .orderBy(asc(bookingPax.createdAt))
}

export async function getPax(id: string) {
  const [row] = await db.select().from(bookingPax).where(eq(bookingPax.id, id)).limit(1)
  return row ?? null
}

export async function createPax(values: typeof bookingPax.$inferInsert) {
  const [row] = await db.insert(bookingPax).values(values).returning()
  return row
}

export async function deletePax(id: string) {
  const [row] = await db
    .delete(bookingPax)
    .where(eq(bookingPax.id, id))
    .returning()
  return row ?? null
}

// ---------------------------------------------------------------------- days

export interface BookingDayWithHotel extends BookingDay {
  hotelName: string | null
  /** The hotel supplier's city — where the guest sleeps that night. */
  hotelCity: string | null
}

export async function listTripDays(bookingId: string): Promise<BookingDayWithHotel[]> {
  return db
    .select({
      id: bookingDays.id,
      bookingId: bookingDays.bookingId,
      dayNumber: bookingDays.dayNumber,
      title: bookingDays.title,
      description: bookingDays.description,
      hotelSupplierId: bookingDays.hotelSupplierId,
      stayNote: bookingDays.stayNote,
      breakfast: bookingDays.breakfast,
      lunch: bookingDays.lunch,
      dinner: bookingDays.dinner,
      createdAt: bookingDays.createdAt,
      updatedAt: bookingDays.updatedAt,
      hotelName: suppliers.name,
      hotelCity: suppliers.city,
    })
    .from(bookingDays)
    .leftJoin(suppliers, eq(suppliers.id, bookingDays.hotelSupplierId))
    .where(eq(bookingDays.bookingId, bookingId))
    .orderBy(asc(bookingDays.dayNumber))
}

export async function upsertTripDay(values: typeof bookingDays.$inferInsert) {
  const [row] = await db
    .insert(bookingDays)
    .values(values)
    .onConflictDoUpdate({
      target: [bookingDays.bookingId, bookingDays.dayNumber],
      set: {
        title: values.title,
        description: values.description,
        hotelSupplierId: values.hotelSupplierId,
        stayNote: values.stayNote,
        breakfast: values.breakfast,
        lunch: values.lunch,
        dinner: values.dinner,
        updatedAt: new Date(),
      },
    })
    .returning()
  return row
}

export async function updateTripDay(
  id: string,
  values: Partial<typeof bookingDays.$inferInsert>
) {
  const [row] = await db
    .update(bookingDays)
    .set(values)
    .where(eq(bookingDays.id, id))
    .returning()
  return row ?? null
}

export async function deleteTripDay(id: string): Promise<BookingDay | null> {
  const [row] = await db.delete(bookingDays).where(eq(bookingDays.id, id)).returning()
  return row ?? null
}

/** Seeds a trip's day-by-day plan from its linked package — a starting point
 * the agent then edits since the actual booked hotel often differs. */
export async function seedTripDaysFromItinerary(
  bookingId: string,
  itineraryId: string
): Promise<void> {
  const days = await db
    .select()
    .from(itineraryDays)
    .where(eq(itineraryDays.itineraryId, itineraryId))
    .orderBy(asc(itineraryDays.dayNumber))

  if (days.length === 0) return

  await db.insert(bookingDays).values(
    days.map((day) => ({
      bookingId,
      dayNumber: day.dayNumber,
      title: day.title,
      description: day.description,
      hotelSupplierId: day.hotelSupplierId,
      stayNote: day.stayNote,
      breakfast: day.breakfast,
      lunch: day.lunch,
      dinner: day.dinner,
    }))
  )
}

// ------------------------------------------------------------- itinerary PDF

/**
 * The trip laid out as the customer's itinerary PDF, with the guest box
 * filled from the booking itself: customer, real dates, head count and the
 * passenger list. Days are the trip's own (the hotels actually booked); the
 * overview, photos, inclusions and terms come from the package or quote it was
 * booked from, when there is one. Pricing is the trip's grand total.
 */
export async function getTripItineraryDocument(bookingId: string): Promise<{
  booking: Booking
  data: ItineraryDocumentData
  guest: PdfGuest
  passengers: { name: string; age: number | null }[]
} | null> {
  const booking = await getBookingRaw(bookingId)
  if (!booking) return null

  const [[customer], tripDays, pax, source] = await Promise.all([
    db
      .select({ name: customers.name, phone: customers.phone })
      .from(customers)
      .where(eq(customers.id, booking.customerId))
      .limit(1),
    listTripDays(bookingId),
    listPax(bookingId),
    booking.itineraryId ? getItineraryDetail(booking.itineraryId) : Promise.resolve(null),
  ])

  const nights = Math.max(
    0,
    differenceInCalendarDays(parseISO(booking.endDate), parseISO(booking.startDate))
  )

  // Trip days were copied from the source when the trip was created, so their
  // ids differ: day photos are matched across by day number instead.
  const days = tripDays.length ? tripDays : (source?.days ?? [])
  const tripDayByNumber = new Map(days.map((day) => [day.dayNumber, day.id]))
  const sourceDayNumber = new Map(source?.days.map((day) => [day.id, day.dayNumber]) ?? [])
  const images = (source?.images ?? []).flatMap((image) => {
    if (!image.dayId) return [image]
    const dayId = tripDayByNumber.get(sourceDayNumber.get(image.dayId) ?? -1)
    return dayId ? [{ ...image, dayId }] : []
  })

  const data: ItineraryDocumentData = {
    itinerary: {
      code: booking.code,
      title: booking.title,
      destination: booking.destination ?? source?.itinerary.destination ?? null,
      durationDays: nights + 1,
      durationNights: nights,
      summary: source?.itinerary.summary ?? null,
      coverImageUrl: source?.itinerary.coverImageUrl ?? null,
      pricingMode: "fixed",
      pricePerAdult: null,
      pricePerChild: null,
      fixedPrice: booking.grandTotal || null,
      inclusions: source?.itinerary.inclusions ?? null,
      exclusions: source?.itinerary.exclusions ?? null,
      termsAndConditions: source?.itinerary.termsAndConditions ?? null,
      validUntil: null,
    },
    days: days.map((day) => ({
      id: day.id,
      dayNumber: day.dayNumber,
      title: day.title,
      description: day.description,
      hotelName: day.hotelName,
      hotelCity: day.hotelCity,
      stayNote: day.stayNote,
      breakfast: day.breakfast,
      lunch: day.lunch,
      dinner: day.dinner,
    })),
    images: images.map((image) => ({
      id: image.id,
      dayId: image.dayId,
      url: image.url,
      caption: image.caption,
    })),
  }

  return {
    booking,
    data,
    guest: {
      name: customer?.name ?? null,
      phone: customer?.phone ?? null,
      arrival: booking.startDate,
      departure: booking.endDate,
      adults: booking.adults,
      children: booking.children,
      infants: booking.infants,
    },
    // Lead traveller first, then in the order they were added.
    passengers: [...pax]
      .sort((a, b) => b.isLead - a.isLead)
      .map((person) => ({ name: person.name, age: person.age })),
  }
}
