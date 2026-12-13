import type { ReactNode } from "react"
import Link from "next/link"
import { notFound } from "next/navigation"
import { ArrowLeftIcon, DownloadIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PageHeader } from "@/components/shared/page-header"
import { StatusBadge } from "@/components/shared/status-badge"
import { AuthorizationError } from "@/lib/action"
import { formatDate, formatPax, formatPhone } from "@/lib/format"
import { canViewAll } from "@/lib/rbac"
import { getBookingRaw, listPax, listTripDays } from "@/lib/services/booking.service"
import { getCustomer } from "@/lib/services/customer.service"
import { listAssignmentsByBooking } from "@/lib/services/vehicle.service"
import type { SessionPayload } from "@/types/auth"
import { AddDay, AddPassenger, DayActions, RemovePassenger, TripActions } from "./trip-overview-actions"

/**
 * A trip for roles without `booking:view_money`: the plan and the passengers to
 * edit, the vehicle, and the itinerary PDF to share. The data is rendered on the
 * server and only named fields go to the buttons, so no amount is ever sent to
 * the browser. Every action revalidates this path, which refreshes the page.
 */
export async function TripOverview({
  tripId,
  session,
}: {
  tripId: string
  session: SessionPayload
}) {
  const trip = await getBookingRaw(tripId)
  if (!trip) notFound()
  if (!canViewAll(session.role, "booking") && trip.assignedTo !== session.userId) {
    throw new AuthorizationError()
  }

  const [customer, days, pax, assignments] = await Promise.all([
    getCustomer(trip.customerId),
    listTripDays(tripId),
    listPax(tripId),
    listAssignmentsByBooking(tripId),
  ])

  const facts = [
    ["Destination", trip.destination || "—"],
    ["Travel dates", `${formatDate(trip.startDate)} – ${formatDate(trip.endDate)}`],
    ["Travellers", formatPax(trip.adults, trip.children, trip.infants)],
  ]

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 h-7 w-fit px-2 text-xs text-muted-foreground"
          render={<Link href="/admin/trips" />}
        >
          <ArrowLeftIcon data-icon="inline-start" />
          All trips
        </Button>

        <PageHeader
          title={trip.title}
          description={[trip.code, customer?.name, customer && formatPhone(customer.phone)]
            .filter(Boolean)
            .join(" · ")}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={trip.status} />
              <Button
                size="sm"
                render={<a href={`/admin/trips/${tripId}/itinerary/download`} download />}
              >
                <DownloadIcon data-icon="inline-start" />
                Itinerary PDF
              </Button>
              <TripActions
                status={trip.status}
                trip={{
                  id: trip.id,
                  customerId: trip.customerId,
                  itineraryId: trip.itineraryId,
                  title: trip.title,
                  destination: trip.destination,
                  startDate: trip.startDate,
                  endDate: trip.endDate,
                  adults: trip.adults,
                  children: trip.children,
                  infants: trip.infants,
                  grandTotal: 0,
                }}
              />
            </div>
          }
        />
      </div>

      <dl className="grid divide-y overflow-hidden rounded-xl border bg-card sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {facts.map(([label, value]) => (
          <div key={label} className="p-5">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="mt-1 font-medium">{value}</dd>
          </div>
        ))}
      </dl>

      <Section
        title="Itinerary"
        action={
          <AddDay
            tripId={tripId}
            nextDayNumber={Math.max(0, ...days.map((day) => day.dayNumber)) + 1}
          />
        }
        empty={days.length === 0 && "No day-by-day plan yet."}
      >
        {days.map((day) => {
          const meals = [
            day.breakfast && "Breakfast",
            day.lunch && "Lunch",
            day.dinner && "Dinner",
          ].filter(Boolean)
          return (
            <li key={day.id} className="flex items-start justify-between gap-3 px-5 py-4">
              <div className="min-w-0">
                <p className="font-medium">
                  Day {day.dayNumber}: {day.title}
                </p>
                {(day.hotelName || day.stayNote) && (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Stay: {[day.hotelName, day.stayNote].filter(Boolean).join(" — ")}
                  </p>
                )}
                {meals.length > 0 && (
                  <p className="mt-0.5 text-xs text-muted-foreground">Meals: {meals.join(", ")}</p>
                )}
                {day.description && (
                  <p className="mt-1 whitespace-pre-line text-sm text-muted-foreground">
                    {day.description}
                  </p>
                )}
              </div>
              <DayActions tripId={tripId} day={day} />
            </li>
          )
        })}
      </Section>

      <Section
        title="Passengers"
        action={<AddPassenger tripId={tripId} />}
        empty={pax.length === 0 && "No passengers added yet."}
      >
        {pax.map((person) => (
          <li key={person.id} className="flex items-center justify-between gap-3 px-5 py-3">
            <div className="min-w-0">
              <p className="font-medium">{person.name}</p>
              <p className="text-xs text-muted-foreground">
                {[
                  person.age ? `${person.age} yrs` : null,
                  person.gender,
                  person.phone ? formatPhone(person.phone) : null,
                  person.idType && person.idNumber ? `${person.idType} ${person.idNumber}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || "No additional details"}
              </p>
            </div>
            <RemovePassenger id={person.id} name={person.name} />
          </li>
        ))}
      </Section>

      <Section title="Vehicles" empty={assignments.length === 0 && "No vehicle assigned yet."}>
        {assignments.map((assignment) => (
          <li key={assignment.id} className="px-5 py-3">
            <p className="font-mono font-medium">{assignment.regNumber}</p>
            <p className="text-xs text-muted-foreground">
              {formatDate(assignment.startDate)} – {formatDate(assignment.endDate)}
              {assignment.driverName
                ? ` · ${assignment.driverName} (${formatPhone(assignment.driverPhone)})`
                : " · no driver"}
            </p>
          </li>
        ))}
      </Section>
    </div>
  )
}

function Section({
  title,
  action,
  empty,
  children,
}: {
  title: string
  action?: ReactNode
  /** Message to show instead of the list, when there is nothing in it. */
  empty: string | false
  children: ReactNode
}) {
  return (
    <section className="overflow-hidden rounded-xl border bg-card">
      <header className="flex min-h-12 items-center justify-between gap-3 border-b py-2 pr-3 pl-5">
        <h2 className="text-sm font-medium">{title}</h2>
        {action}
      </header>
      {empty ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y">{children}</ul>
      )}
    </section>
  )
}
