/*
 * The layout of this page (heading, search box, status filter, table and
 * pagination) follows the payments page of MakePay for Medusa, under this
 * notice:
 *
 * MIT License
 *
 * Copyright (c) MakeCrypto
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { defineRouteConfig } from "@medusajs/admin-sdk"
import { CurrencyDollar, MagnifyingGlassMini } from "@medusajs/icons"
import { Badge, Container, Heading, Input, Select, Table, Text } from "@medusajs/ui"
import { useEffect, useState } from "react"
import { Link } from "react-router-dom"

const PAGE_SIZE = 20

type BsvListPayment = {
  address: string
  session_id: string | null
  txid: string | null
  order_id: string | null
  order_display_id: number | null
  currency_code: string
  amount: number
  amount_bsv: string
  status: string
  badges: string[]
  updated_at: number
}

type ListResult = { payments: BsvListPayment[]; count: number }

// The badge color of each status, the same as on the order page.
const BADGE_COLORS: Record<string, "red" | "orange" | "blue" | "green" | "grey"> = {
  Pending: "orange",
  Confirming: "blue",
  Complete: "green",
  Cancelled: "red",
  Underpaid: "red",
  Overpaid: "orange",
  "Paid late": "orange",
  "Paid partial": "orange",
  "Multiple payments": "orange",
  Invalid: "red",
  TN: "orange",
}

const BsvPaymentsPage = () => {
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState("all")
  const [pageIndex, setPageIndex] = useState(0)
  const [result, setResult] = useState<ListResult>({ payments: [], count: 0 })

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setQuery(search.trim())
      setPageIndex(0)
    }, 300)

    return () => window.clearTimeout(timeout)
  }, [search])

  useEffect(() => {
    let active = true
    const params = new URLSearchParams({
      status,
      limit: String(PAGE_SIZE),
      offset: String(pageIndex * PAGE_SIZE),
    })

    if (query) {
      params.set("q", query)
    }

    // The dashboard signs admins in with a session cookie; the backend is on
    // the same origin unless the admin is built with VITE_BACKEND_URL.
    fetch(`${import.meta.env.VITE_BACKEND_URL ?? ""}/admin/bsv/payments?${params}`, {
      credentials: "include",
    })
      .then((res) => {
        if (!res.ok) {
          throw new Error(`${res.status}`)
        }
        return res.json() as Promise<ListResult>
      })
      .then((found) => {
        if (active) {
          setResult(found)
        }
      })
      .catch(() => {})

    return () => {
      active = false
    }
  }, [query, status, pageIndex])

  const { payments, count } = result
  const pageCount = Math.max(1, Math.ceil(count / PAGE_SIZE))

  return (
    <Container className="divide-y p-0">
      <div className="flex flex-col gap-y-4 px-6 py-4 lg:flex-row lg:items-end lg:justify-between lg:gap-x-6">
        <div>
          <Heading level="h1">BSV payments</Heading>
          <Text size="small" className="mt-1 text-ui-fg-subtle">
            Payments created by this Medusa installation. Statuses are
            read-only.
          </Text>
        </div>
        <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto">
          <div className="relative min-w-0 sm:w-72">
            <MagnifyingGlassMini
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 z-10 -translate-y-1/2 text-ui-fg-muted"
            />
            <Input
              aria-label="Search BSV payments"
              className="w-full pl-8"
              placeholder="Search address, order, or txid"
              size="small"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <Select
            size="small"
            value={status}
            onValueChange={(value) => {
              setStatus(value)
              setPageIndex(0)
            }}
          >
            <Select.Trigger aria-label="Filter by BSV status" className="min-w-40">
              <Select.Value />
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="all">All statuses</Select.Item>
              <Select.Item value="complete">Complete</Select.Item>
              <Select.Item value="pending">Pending</Select.Item>
              <Select.Item value="cancelled">Cancelled</Select.Item>
              <Select.Item value="unusual">Unusual</Select.Item>
            </Select.Content>
          </Select>
        </div>
      </div>

      <div className="overflow-x-auto">
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>Payment</Table.HeaderCell>
              <Table.HeaderCell>Order</Table.HeaderCell>
              <Table.HeaderCell className="text-right">Amount</Table.HeaderCell>
              <Table.HeaderCell>BSV</Table.HeaderCell>
              <Table.HeaderCell>Updated</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {payments.length === 0 && (
              <Table.Row>
                <td colSpan={5} className="h-32 px-6 py-0 text-center">
                  <Text size="small" weight="plus">
                    No BSV payments found
                  </Text>
                </td>
              </Table.Row>
            )}

            {payments.map((payment) => (
              <Table.Row key={payment.address}>
                <Table.Cell>
                  <Text size="small" weight="plus" family="mono">
                    {payment.address}
                  </Text>
                  {payment.session_id && (
                    <Text size="xsmall" className="mt-0.5 text-ui-fg-subtle" family="mono">
                      {payment.session_id}
                    </Text>
                  )}
                  {payment.txid && (
                    <Text size="xsmall" className="mt-0.5 text-ui-fg-subtle break-all" family="mono">
                      txid {payment.txid}
                    </Text>
                  )}
                </Table.Cell>
                <Table.Cell>
                  {payment.order_id ? (
                    <Link
                      className="text-ui-fg-interactive hover:text-ui-fg-interactive-hover txt-compact-small-plus"
                      to={`/orders/${encodeURIComponent(payment.order_id)}`}
                    >
                      {payment.order_display_id ?? payment.order_id}
                    </Link>
                  ) : (
                    <Text size="small" className="text-ui-fg-subtle">
                      Pending order
                    </Text>
                  )}
                </Table.Cell>
                <Table.Cell className="text-right">
                  <Text size="small" weight="plus">
                    {new Intl.NumberFormat(undefined, {
                      style: "currency",
                      currency: payment.currency_code.toUpperCase(),
                    }).format(payment.amount)}
                  </Text>
                  <Text size="xsmall" className="text-ui-fg-subtle">
                    {payment.amount_bsv} BSV
                  </Text>
                </Table.Cell>
                <Table.Cell>
                  <div className="flex flex-wrap gap-1">
                    {[payment.status, ...payment.badges.filter((badge) => badge !== payment.status)].map(
                      (label) =>
                        label === "TN" ? (
                          <Badge key={label} color="orange" size="2xsmall" title="Testnet">
                            TN
                          </Badge>
                        ) : (
                          <Badge key={label} color={BADGE_COLORS[label] ?? "grey"} size="2xsmall">
                            {label}
                          </Badge>
                        )
                    )}
                  </div>
                </Table.Cell>
                <Table.Cell>
                  <Text size="small">{new Date(payment.updated_at).toLocaleString()}</Text>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>

      <Table.Pagination
        count={count}
        pageSize={PAGE_SIZE}
        pageIndex={pageIndex}
        pageCount={pageCount}
        canPreviousPage={pageIndex > 0}
        canNextPage={(pageIndex + 1) * PAGE_SIZE < count}
        previousPage={() => setPageIndex((current) => Math.max(0, current - 1))}
        nextPage={() => setPageIndex((current) => Math.min(pageCount - 1, current + 1))}
      />
    </Container>
  )
}

export const config = defineRouteConfig({
  label: "BSV",
  icon: CurrencyDollar,
})

export default BsvPaymentsPage
