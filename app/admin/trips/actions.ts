"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { ActionFailure, AuthorizationError, defineAction } from "@/lib/action"
import { diffChanges, recordAudit } from "@/lib/audit"
import { nextBookingCode } from "@/lib/codes"
import { computeTotals, percentToBps } from "@/lib/money"
import { canViewAll, hasPermission } from "@/lib/rbac"
import * as service from "@/lib/services/booking.service"
import * as itineraryService from "@/lib/services/itinerary.service"
import * as leadService from "@/lib/services/lead.service"
import {
  PickerQuerySchema,
  uuidSchema,
  type PickerOption,
} from "@/validations/common.validation"
import {
  BookingListParamsSchema,
  BookingPaxSchema,
  CancelBookingSchema,
  CreateBookingSchema,
  DEFAULT_TAX_RATE_PERCENT,
  DeleteBookingSchema,
  DeletePaxSchema,
  DeleteTripCostSchema,
  DeleteTripDaySchema,
  TripCostFormSchema,
  TripDaySchema,
  TripPlanFormSchema,
  UpdateBookingSchema,
  UpdateBookingStatusSchema,
  UpdateTripCostSchema,
  UpdateTripDaySchema,
  UpdateTripPlanSchema,
} from "@/validations/booking.validation"
import type { SessionPayload } from "@/types/auth"

function scopeFor(session: SessionPayload): string | null {
  return canViewAll(session.role, "booking") ? null : session.userId
}

/**
 * `scopeFor` restricts list views to a sales user's own pipeline, but a
 * per-record action reached by id has to re-apply the same restriction
 * itself — otherwise a sales user can act on any booking by id/URL even
 * though it's filtered out of their own list view.
 */
function assertBookingInScope(
  session: SessionPayload,
  booking: { assignedTo: string | null }
): void {
  const scope = scopeFor(session)
  if (scope && booking.assignedTo !== scope) {
    throw new AuthorizationError()
  }
}

/** The full trip form reads and sets the price, so it needs to be visible. */
function assertCanSeeMoney(session: SessionPayload): void {
  if (!hasPermission(session.role, "booking:view_money")) throw new AuthorizationError()
}

/**
 * Derives the money columns from the form.
 *
 * Per-pax pricing is expanded here rather than in the UI so the stored subtotal
 * always matches the head count, and `computeTotals` is the same helper the
 * invoice generator uses — the two can never disagree.
 */
function priceBooking(input: z.output<typeof CreateBookingSchema>) {
  const subtotal =
    input.pricingMode === "per_pax"
      ? (input.pricePerAdult ?? 0) * input.adults +
        (input.pricePerChild ?? 0) * input.children
      : input.sellSubtotal

  const totals = computeTotals({
    subtotal,
    discount: input.discount,
    taxRateBps: percentToBps(input.taxRatePercent),
  })

  return {
    pricingMode: input.pricingMode,
    pricePerAdult: input.pricePerAdult ?? null,
    pricePerChild: input.pricePerChild ?? null,
    sellSubtotal: totals.subtotal,
    discount: totals.discount,
    taxRateBps: totals.taxRateBps,
    taxAmount: totals.taxAmount,
    grandTotal: totals.grandTotal,
  }
}

export const fetchBookings = defineAction({
  name: "fetchBookings",
  permission: "booking:view",
  schema: BookingListParamsSchema,
  handler: async (params, { session }) =>
    hasPermission(session.role, "booking:view_money")
      ? service.listBookings(params, scopeFor(session))
      : service.listBookingsWithoutMoney(params, scopeFor(session)),
})

export const fetchBooking = defineAction({
  name: "fetchBooking",
  permission: "booking:view",
  schema: z.object({ id: uuidSchema }),
  handler: async ({ id }, { session }) => {
    const raw = await service.getBookingRaw(id)
    if (!raw) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, raw)

    const booking = await service.getBooking(id)
    if (!booking) throw new ActionFailure("Booking not found")
    return hasPermission(session.role, "booking:view_money")
      ? booking
      : service.withoutMoney(booking)
  },
})

export const fetchBookingOptions = defineAction({
  name: "fetchBookingOptions",
  permission: "booking:view",
  schema: PickerQuerySchema,
  handler: async (query): Promise<PickerOption[]> => {
    const rows = await service.getBookingOptions(query)
    return rows.map((b) => ({
      value: b.id,
      label: `${b.code} — ${b.customerName}`,
      hint: b.title || undefined,
    }))
  },
})

export const fetchBookingLedger = defineAction({
  name: "fetchBookingLedger",
  permission: "booking:view_money",
  schema: z.object({ id: uuidSchema }),
  handler: async ({ id }) => service.getBookingLedger(id),
})

export const fetchTripCosts = defineAction({
  name: "fetchTripCosts",
  permission: "cost:view",
  schema: z.object({ bookingId: uuidSchema }),
  handler: async ({ bookingId }) => service.listTripCosts(bookingId),
})

export const fetchPax = defineAction({
  name: "fetchPax",
  permission: "booking:view",
  schema: z.object({ bookingId: uuidSchema }),
  handler: async ({ bookingId }, { session }) => {
    const booking = await service.getBookingRaw(bookingId)
    if (!booking) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, booking)
    return service.listPax(bookingId)
  },
})

export const createBooking = defineAction({
  name: "createBooking",
  permission: "booking:create",
  schema: CreateBookingSchema,
  handler: async (input, { session }) => {
    assertCanSeeMoney(session)
    const code = await nextBookingCode(new Date(input.startDate))

    const booking = await service.createBooking({
      code,
      customerId: input.customerId,
      leadId: input.leadId ?? null,
      itineraryId: input.itineraryId ?? null,
      title: input.title,
      destination: input.destination,
      startDate: input.startDate,
      endDate: input.endDate,
      adults: input.adults,
      children: input.children,
      infants: input.infants,
      ...priceBooking(input),
      assignedTo: input.assignedTo ?? session.userId,
      notes: input.notes,
      internalNotes: input.internalNotes,
      createdBy: session.userId,
    })

    // A package pre-fills the day-by-day plan; the agent edits it from there
    // since the hotel actually booked often differs from the template.
    if (input.itineraryId) {
      await service.seedTripDaysFromItinerary(booking.id, input.itineraryId)
    }

    // Converting an enquiry marks it won, so the pipeline stays honest.
    if (input.leadId) {
      const lead = await leadService.getLeadRaw(input.leadId)
      if (lead && lead.status !== "won") {
        await leadService.updateLead(input.leadId, {
          status: "won",
          closedAt: new Date(),
        })
        await leadService.logActivity(
          input.leadId,
          "converted",
          `Converted to booking ${code}`,
          session.userId
        )
      }
    }

    await recordAudit({
      entity: "bookings",
      entityId: booking.id,
      action: "create",
      summary: `Created booking ${code}`,
      session,
    })

    revalidatePath("/admin/trips")
    revalidatePath("/admin/leads")
    return booking
  },
})

export const updateBooking = defineAction({
  name: "updateBooking",
  permission: "booking:update",
  schema: UpdateBookingSchema,
  handler: async (input, { session }) => {
    assertCanSeeMoney(session)
    const { id } = input
    const before = await service.getBookingRaw(id)
    if (!before) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, before)
    if (before.status === "cancelled") {
      throw new ActionFailure("A cancelled booking cannot be edited")
    }

    const booking = await service.updateBooking(id, {
      customerId: input.customerId,
      itineraryId: input.itineraryId ?? null,
      title: input.title,
      destination: input.destination,
      startDate: input.startDate,
      endDate: input.endDate,
      adults: input.adults,
      children: input.children,
      infants: input.infants,
      ...priceBooking(input),
      assignedTo: input.assignedTo ?? null,
      notes: input.notes,
      internalNotes: input.internalNotes,
    })
    if (!booking) throw new ActionFailure("Booking not found")

    await recordAudit({
      entity: "bookings",
      entityId: id,
      action: "update",
      summary: `Updated booking ${booking.code}`,
      changes: diffChanges(before, booking),
      session,
    })

    revalidatePath("/admin/trips")
    revalidatePath(`/admin/trips/${id}`)
    return booking
  },
})

/**
 * Creates a trip for someone who cannot see trip money. The price is taken from
 * the chosen package; with no package it stays at zero for the office to fill in.
 */
export const createTripPlan = defineAction({
  name: "createTripPlan",
  permission: "booking:create",
  schema: TripPlanFormSchema,
  handler: async (input, { session }) => {
    const source = input.itineraryId
      ? await itineraryService.getItineraryDetailFor(session.role, input.itineraryId)
      : null
    if (input.itineraryId && !source) throw new ActionFailure("Package not found")

    const code = await nextBookingCode(new Date(input.startDate))
    const booking = await service.createBooking({
      ...input,
      code,
      itineraryId: input.itineraryId ?? null,
      ...priceBooking({
        ...input,
        pricingMode: source?.itinerary.pricingMode ?? "fixed",
        pricePerAdult: source?.itinerary.pricePerAdult ?? undefined,
        pricePerChild: source?.itinerary.pricePerChild ?? undefined,
        sellSubtotal: source?.itinerary.fixedPrice ?? 0,
        discount: 0,
        taxRatePercent: DEFAULT_TAX_RATE_PERCENT,
      }),
      assignedTo: session.userId,
      createdBy: session.userId,
    })
    if (input.itineraryId) {
      await service.seedTripDaysFromItinerary(booking.id, input.itineraryId)
    }

    await recordAudit({
      entity: "bookings",
      entityId: booking.id,
      action: "create",
      summary: `Created booking ${code}`,
      session,
    })

    revalidatePath("/admin/trips")
    // The id only: the row itself carries the price.
    return { id: booking.id }
  },
})

/**
 * Edits a trip for someone who cannot see trip money. The agreed price, discount
 * and GST stay as they are; a per-person trip is re-totalled for the new head count.
 */
export const updateTripPlan = defineAction({
  name: "updateTripPlan",
  permission: "booking:update",
  schema: UpdateTripPlanSchema,
  handler: async (input, { session }) => {
    const { id } = input
    const before = await service.getBookingRaw(id)
    if (!before) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, before)
    if (before.status === "cancelled") {
      throw new ActionFailure("A cancelled booking cannot be edited")
    }

    const itineraryId = input.itineraryId ?? null
    if (itineraryId && itineraryId !== before.itineraryId) {
      const source = await itineraryService.getItineraryDetailFor(session.role, itineraryId)
      if (!source) throw new ActionFailure("Package not found")
    }

    const headCountChanged =
      input.adults !== before.adults || input.children !== before.children
    const repriced =
      before.pricingMode === "per_pax" && headCountChanged
        ? priceBooking({
            ...input,
            pricingMode: "per_pax",
            pricePerAdult: before.pricePerAdult ?? undefined,
            pricePerChild: before.pricePerChild ?? undefined,
            sellSubtotal: 0,
            discount: before.discount,
            taxRatePercent: before.taxRateBps / 100,
          })
        : {}

    // Notes are not on the edit form, so they are left alone here.
    const booking = await service.updateBooking(id, {
      customerId: input.customerId,
      itineraryId,
      title: input.title,
      destination: input.destination,
      startDate: input.startDate,
      endDate: input.endDate,
      adults: input.adults,
      children: input.children,
      infants: input.infants,
      ...repriced,
    })
    if (!booking) throw new ActionFailure("Booking not found")

    await recordAudit({
      entity: "bookings",
      entityId: id,
      action: "update",
      summary: `Updated booking ${booking.code}`,
      changes: diffChanges(before, booking),
      session,
    })

    revalidatePath("/admin/trips")
    revalidatePath(`/admin/trips/${id}`)
    return { id }
  },
})

export const updateBookingStatus = defineAction({
  name: "updateBookingStatus",
  permission: "booking:update",
  schema: UpdateBookingStatusSchema,
  handler: async ({ id, status }, { session }) => {
    const before = await service.getBookingRaw(id)
    if (!before) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, before)
    if (before.status === "cancelled") {
      throw new ActionFailure("A cancelled booking cannot change status")
    }
    if (status === "cancelled") {
      throw new ActionFailure("Use the cancel action so a reason is recorded")
    }

    const booking = await service.updateBooking(id, {
      status,
      completedAt: status === "completed" ? new Date() : null,
    })

    await recordAudit({
      entity: "bookings",
      entityId: id,
      action: "status_change",
      summary: `${before.code}: ${before.status} → ${status}`,
      changes: { status: { from: before.status, to: status } },
      session,
    })

    revalidatePath("/admin/trips")
    revalidatePath(`/admin/trips/${id}`)
    // Not the row: it carries the price, which not every role may see.
    return { id, status: booking?.status ?? status }
  },
})

export const cancelBooking = defineAction({
  name: "cancelBooking",
  permission: "booking:cancel",
  schema: CancelBookingSchema,
  handler: async ({ id, cancellationReason, cancellationCharge }, { session }) => {
    const before = await service.getBookingRaw(id)
    if (!before) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, before)
    if (before.status === "cancelled") {
      throw new ActionFailure("This booking is already cancelled")
    }

    const booking = await service.updateBooking(id, {
      status: "cancelled",
      cancelledAt: new Date(),
      cancellationReason,
      cancellationCharge: cancellationCharge ?? null,
    })

    await recordAudit({
      entity: "bookings",
      entityId: id,
      action: "cancel",
      summary: `Cancelled booking ${before.code} — ${cancellationReason}`,
      session,
    })

    revalidatePath("/admin/trips")
    revalidatePath(`/admin/trips/${id}`)
    return booking
  },
})

export const deleteBooking = defineAction({
  name: "deleteBooking",
  permission: "booking:delete",
  schema: DeleteBookingSchema,
  handler: async ({ id }, { session }) => {
    const before = await service.getBookingRaw(id)
    if (!before) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, before)

    const ledger = await service.getBookingLedger(id)
    if (ledger.received > 0) {
      throw new ActionFailure(
        "Money has been received against this booking — cancel it instead of deleting"
      )
    }

    await service.softDeleteBooking(id)
    await recordAudit({
      entity: "bookings",
      entityId: id,
      action: "delete",
      summary: `Deleted booking ${before.code}`,
      session,
    })
    revalidatePath("/admin/trips")
    return { id }
  },
})

// ------------------------------------------------------------- trip costing

export const createTripCost = defineAction({
  name: "createTripCost",
  permission: "cost:create",
  schema: TripCostFormSchema,
  handler: async (input, { session }) => {
    const item = await service.createTripCost({
      ...input,
      supplierId: input.supplierId ?? null,
      vehicleId: input.vehicleId ?? null,
      // Denormalised so every report reads a stored number instead of recomputing.
      costAmount: input.unitCost * input.quantity,
      createdBy: session.userId,
    })

    await recordAudit({
      entity: "trip_cost_items",
      entityId: item.id,
      action: "create",
      summary: `Added ${input.category} cost: ${input.description}`,
      session,
    })

    revalidatePath(`/admin/trips/${input.bookingId}`)
    return item
  },
})

export const updateTripCost = defineAction({
  name: "updateTripCost",
  permission: "cost:update",
  schema: UpdateTripCostSchema,
  handler: async ({ id, ...input }, { session }) => {
    const before = await service.getTripCost(id)
    if (!before) throw new ActionFailure("Cost line not found")

    const costAmount = input.unitCost * input.quantity
    if (costAmount < before.paidAmount) {
      throw new ActionFailure(
        "Cost cannot be lower than what has already been paid to the supplier"
      )
    }

    const item = await service.updateTripCost(id, {
      ...input,
      supplierId: input.supplierId ?? null,
      vehicleId: input.vehicleId ?? null,
      costAmount,
    })
    if (!item) throw new ActionFailure("Cost line not found")

    await recordAudit({
      entity: "trip_cost_items",
      entityId: id,
      action: "update",
      summary: `Updated cost line: ${input.description}`,
      changes: diffChanges(before, item),
      session,
    })

    revalidatePath(`/admin/trips/${input.bookingId}`)
    return item
  },
})

export const deleteTripCost = defineAction({
  name: "deleteTripCost",
  permission: "cost:delete",
  schema: DeleteTripCostSchema,
  handler: async ({ id }, { session }) => {
    const before = await service.getTripCost(id)
    if (!before) throw new ActionFailure("Cost line not found")
    if (before.paidAmount > 0) {
      throw new ActionFailure(
        "This line has supplier payments against it and cannot be deleted"
      )
    }

    await service.softDeleteTripCost(id)
    await recordAudit({
      entity: "trip_cost_items",
      entityId: id,
      action: "delete",
      summary: `Removed cost line: ${before.description}`,
      session,
    })
    revalidatePath(`/admin/trips/${before.bookingId}`)
    return { id }
  },
})

// ------------------------------------------------------------------ pax list

export const addPax = defineAction({
  name: "addPax",
  permission: "booking:update",
  schema: BookingPaxSchema,
  handler: async (input, { session }) => {
    const booking = await service.getBookingRaw(input.bookingId)
    if (!booking) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, booking)

    const pax = await service.createPax({
      ...input,
      age: input.age ?? null,
    })
    revalidatePath(`/admin/trips/${input.bookingId}`)
    return pax
  },
})

export const removePax = defineAction({
  name: "removePax",
  permission: "booking:update",
  schema: DeletePaxSchema,
  handler: async ({ id }, { session }) => {
    const pax = await service.getPax(id)
    if (!pax) throw new ActionFailure("Passenger not found")
    const booking = await service.getBookingRaw(pax.bookingId)
    if (!booking) throw new ActionFailure("Booking not found")
    assertBookingInScope(session, booking)

    const deleted = await service.deletePax(id)
    if (deleted) revalidatePath(`/admin/trips/${deleted.bookingId}`)
    return { id }
  },
})

// ---------------------------------------------------------------------- days

export const fetchTripDays = defineAction({
  name: "fetchTripDays",
  permission: "booking:view",
  schema: z.object({ bookingId: uuidSchema }),
  handler: async ({ bookingId }) => service.listTripDays(bookingId),
})

export const saveTripDay = defineAction({
  name: "saveTripDay",
  permission: "booking:update",
  schema: TripDaySchema,
  handler: async (input) => {
    const day = await service.upsertTripDay(input)
    revalidatePath(`/admin/trips/${input.bookingId}`)
    return day
  },
})

export const updateTripDay = defineAction({
  name: "updateTripDay",
  permission: "booking:update",
  schema: UpdateTripDaySchema,
  handler: async ({ id, ...values }) => {
    const day = await service.updateTripDay(id, values)
    if (!day) throw new ActionFailure("Day not found")
    revalidatePath(`/admin/trips/${values.bookingId}`)
    return day
  },
})

export const deleteTripDay = defineAction({
  name: "deleteTripDay",
  permission: "booking:update",
  schema: DeleteTripDaySchema,
  handler: async ({ id }) => {
    const day = await service.deleteTripDay(id)
    if (day) revalidatePath(`/admin/trips/${day.bookingId}`)
    return { id }
  },
})
