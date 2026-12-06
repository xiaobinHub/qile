import { useCallback, useId, useState, type FormEvent } from "react"
import { Plus } from "lucide-react"
import { Badge } from "@shared/components/ui/badge"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@shared/components/ui/field"
import { Input } from "@shared/components/ui/input"
import { Textarea } from "@shared/components/ui/textarea"
import { useResource, type LibraryApi } from "./api"
import { memberWriteError, OperationNotice, type MemberOperations } from "./member-operations"
import { GUANGDONG_AREAS } from "./regions"
import type { Address, AddressInput, Items } from "./types"
import { Button, CheckRow, Loading, NativeSelect, Notice, Overlay, PersonalEmptyState, Retry } from "./ui"

export function AddressSummary({ address }: { address: Address }) {
  const fullAddress = [address.province, address.city, address.area, address.town, address.detail]
    .filter(Boolean)
    .join(" ")
  return (
    <div className="zsd-address-summary">
      <div className="zsd-address-title">
        <strong>{address.name}</strong>
        <span>{address.phone}</span>
        {address.isDefault && <Badge className="zsd-address-default">默认地址</Badge>}
      </div>
      <p>{fullAddress}</p>
    </div>
  )
}

export function AddressEditor({
  api,
  operations,
  address,
  addresses,
  returnFocus,
  onClose,
  onSaved,
  notify,
}: {
  api: LibraryApi
  operations: MemberOperations
  address?: Address
  addresses: Address[]
  returnFocus: HTMLElement
  onClose: () => void
  onSaved: (newId?: string) => void
  notify: (message: string) => void
}) {
  const id = useId()
  const [draft, setDraft] = useState<AddressInput>(() => ({
    name: address?.name ?? "",
    phone: address?.phone ?? "",
    province: address?.province ?? "广东省",
    city: address?.city ?? "",
    area: address?.area ?? "",
    town: address?.town ?? "",
    detail: address?.detail ?? "",
    isDefault: address?.isDefault ?? !addresses.length,
  }))
  const [error, setError] = useState("")
  const [invalid, setInvalid] = useState<"name" | "detail">()
  const outOfProvince = draft.province !== "广东省"
  const cities = [
    ...new Set([...Object.keys(GUANGDONG_AREAS), ...(address?.city ? [address.city] : [])]),
  ]
  const areas = [
    ...new Set([
      ...(GUANGDONG_AREAS[draft.city] ?? []),
      ...(address?.city === draft.city && address.area ? [address.area] : []),
    ]),
  ]
  const areaLabel = ["东莞市", "中山市"].includes(draft.city) ? "镇／街道" : "区／县"

  function edit<K extends keyof AddressInput>(key: K, value: AddressInput[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }))
    if (key === invalid) setInvalid(undefined)
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!operations.canWrite()) return
    setError("")
    const input: AddressInput = {
      ...draft,
      name: draft.name.trim(),
      phone: draft.phone.trim(),
      detail: draft.detail.trim(),
    }
    if (!input.name || input.detail.length < 4) {
      const field = !input.name ? "name" : "detail"
      setInvalid(field)
      event.currentTarget.querySelector<HTMLElement>(`[name='${field}']`)?.focus()
      return
    }
    try {
      const result = await operations.write<Partial<Items<Address>>>("member/addresses/save", {
        ...(address ? { id: address.id } : {}),
        input,
      })
      if (!api.isCurrent()) return
      const oldIds = new Set(addresses.map((item) => item.id))
      const matches = (item: Address) =>
        !oldIds.has(item.id) &&
        item.name === input.name &&
        item.phone === input.phone &&
        item.province === input.province &&
        item.city === input.city &&
        item.area === input.area &&
        item.detail === input.detail
      let savedId = address?.id || result?.items?.find(matches)?.id
      if (!savedId && !result?.items) {
        try {
          savedId = (await api.get<Items<Address>>("member/addresses")).items.find(matches)?.id
        } catch {
          // The confirmed write is retained. The parent reloads its current address list.
        }
      }
      if (!api.isCurrent()) return
      notify("收货地址已保存。")
      onSaved(savedId)
    } catch (cause) {
      if (api.isCurrent()) setError(memberWriteError(cause))
    }
  }

  return (
    <Overlay
      title={address ? "编辑地址" : "新增地址"}
      onClose={onClose}
      returnFocus={returnFocus}
      busy={operations.busy}
      actions={
        <>
          <Button variant="outline" onClick={onClose} disabled={operations.busy}>
            取消
          </Button>
          <Button type="submit" form={id} disabled={!operations.canWrite()}>
            保存地址
          </Button>
        </>
      }
    >
      <form id={id} autoComplete="off" onSubmit={save}>
        <fieldset disabled={operations.busy} className="zsd-address-fields">
          <FieldGroup className="zsd-form-fields">
            <div className="zsd-form-columns">
              <Field data-invalid={invalid === "name" || undefined}>
                <FieldLabel htmlFor={id + "-name"}>收件人姓名</FieldLabel>
                <Input
                  id={id + "-name"}
                  name="name"
                  value={draft.name}
                  required
                  maxLength={24}
                  aria-invalid={invalid === "name" || undefined}
                  aria-describedby={invalid === "name" ? id + "-invalid" : undefined}
                  onChange={(event) => edit("name", event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id + "-phone"}>手机号</FieldLabel>
                <Input
                  id={id + "-phone"}
                  name="phone"
                  type="tel"
                  value={draft.phone}
                  required
                  pattern="1[3-9][0-9]{9}"
                  maxLength={11}
                  onChange={(event) => edit("phone", event.target.value)}
                />
              </Field>
            </div>
            <FieldSet className="zsd-region">
              <FieldLegend>所在地区 · {draft.province}</FieldLegend>
              {outOfProvince ? (
                <p className="zsd-muted">
                  {[draft.city, draft.area, draft.town].filter(Boolean).join(" ")}
                </p>
              ) : (
                <div className="zsd-form-columns">
                  <Field>
                    <FieldLabel htmlFor={id + "-city"}>城市</FieldLabel>
                    <NativeSelect
                      id={id + "-city"}
                      value={draft.city}
                      required
                      onChange={(event) => {
                        const city = event.target.value
                        setDraft((previous) => ({ ...previous, city, area: "", town: "" }))
                      }}
                    >
                      <option value="">请选择城市</option>
                      {cities.map((city) => (
                        <option key={city}>{city}</option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={id + "-area"}>{areaLabel}</FieldLabel>
                    <NativeSelect
                      id={id + "-area"}
                      value={draft.area}
                      required
                      disabled={!draft.city}
                      onChange={(event) => {
                        const area = event.target.value
                        setDraft((previous) => ({ ...previous, area, town: "" }))
                      }}
                    >
                      <option value="">请选择{areaLabel}</option>
                      {areas.map((area) => (
                        <option key={area}>{area}</option>
                      ))}
                    </NativeSelect>
                  </Field>
                </div>
              )}
            </FieldSet>
            <Field data-invalid={invalid === "detail" || undefined}>
              <FieldLabel htmlFor={id + "-detail"}>详细地址</FieldLabel>
              <Textarea
                id={id + "-detail"}
                name="detail"
                value={draft.detail}
                rows={3}
                required
                minLength={4}
                maxLength={160}
                placeholder="街道、楼栋及门牌"
                aria-invalid={invalid === "detail" || undefined}
                aria-describedby={invalid === "detail" ? id + "-invalid" : undefined}
                onChange={(event) => edit("detail", event.target.value)}
              />
            </Field>
            {invalid && (
              <FieldError id={id + "-invalid"}>
                {invalid === "name" ? "请输入收件人姓名。" : "详细地址至少需要 4 个字。"}
              </FieldError>
            )}
            <CheckRow
              checked={draft.isDefault}
              onCheckedChange={(checked) => edit("isDefault", checked === true)}
            >
              设为默认地址
            </CheckRow>
          </FieldGroup>
        </fieldset>
      </form>
      {error && <Notice error>{error}</Notice>}
      <OperationNotice operations={operations} />
    </Overlay>
  )
}

export function AddressesPane({
  api,
  active,
  operations,
  notify,
}: {
  api: LibraryApi
  active: boolean
  operations: MemberOperations
  notify: (message: string) => void
}) {
  const load = useCallback(
    () => api.get<Items<Address>>("member/addresses"),
    [api, operations.revision],
  )
  const addressList = useResource(load, active)
  const [updated, setUpdated] = useState<{ before?: Items<Address>; result: Items<Address> }>()
  const [editor, setEditor] = useState<{ address?: Address; anchor: HTMLElement }>()
  const [removal, setRemoval] = useState<{ address: Address; anchor: HTMLElement }>()
  const [error, setError] = useState("")
  const data = updated && updated.before === addressList.data ? updated.result : addressList.data
  const addresses = data?.items ?? []
  const canChange = active && !addressList.loading && !addressList.error && operations.canWrite()

  async function change(action: "default" | "remove", address: Address) {
    setError("")
    try {
      const next = await operations.write<Partial<Items<Address>>>(`member/addresses/${action}`, {
        id: address.id,
      })
      if (!api.isCurrent()) return
      if (next?.items) setUpdated({ before: addressList.data, result: { items: next.items } })
      setRemoval(undefined)
      notify(action === "default" ? "已设为默认地址。" : "收货地址已删除。")
    } catch (cause) {
      if (api.isCurrent()) setError(memberWriteError(cause))
    }
  }

  return (
    <div className="zsd-stack zsd-addresses">
      <div className="zsd-section-head">
        <div className="zsd-wrap">
          <h2>收货地址</h2>
          {addresses.length > 0 && <span className="zsd-muted">共 {addresses.length} 个</span>}
        </div>
        <Button
          onClick={(event) => {
            setError("")
            setEditor({ anchor: event.currentTarget })
          }}
          disabled={!canChange}
        >
          <Plus data-icon="inline-start" />
          新增地址
        </Button>
      </div>
      {addressList.loading && !data && <Loading label="正在读取收货地址…" />}
      {addressList.error && <Retry message={addressList.error} onRetry={addressList.refresh} />}
      {error && !removal && <Notice error>{error}</Notice>}
      {data && !addresses.length && (
        <PersonalEmptyState title="还没有保存的地址" />
      )}
      {addresses.length > 0 && (
        <ul className="zsd-box zsd-management-list" role="list">
          {addresses.map((address) => (
            <li className="zsd-address-row" key={address.id}>
              <AddressSummary address={address} />
              <div className="zsd-address-actions">
                {!address.isDefault && (
                  <Button
                    variant="ghost"
                    onClick={() => void change("default", address)}
                    disabled={!canChange}
                  >
                    设为默认
                  </Button>
                )}
                <Button
                  variant="outline"
                  onClick={(event) => {
                    setError("")
                    setEditor({ address, anchor: event.currentTarget })
                  }}
                  disabled={!canChange}
                >
                  编辑
                </Button>
                <Button
                  className="zsd-address-delete"
                  variant="ghost"
                  onClick={(event) => {
                    setError("")
                    setRemoval({ address, anchor: event.currentTarget })
                  }}
                  disabled={!canChange}
                >
                  删除
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editor && (
        <AddressEditor
          api={api}
          operations={operations}
          addresses={addresses}
          address={editor.address}
          returnFocus={editor.anchor}
          onClose={() => setEditor(undefined)}
          onSaved={() => setEditor(undefined)}
          notify={notify}
        />
      )}
      {removal && (
        <Overlay
          title="删除收货地址"
          returnFocus={removal.anchor}
          onClose={() => setRemoval(undefined)}
          busy={operations.busy}
          actions={
            <>
              <Button
                variant="outline"
                disabled={operations.busy}
                onClick={() => setRemoval(undefined)}
              >
                取消
              </Button>
              <Button
                variant="destructive"
                disabled={!canChange}
                onClick={() => void change("remove", removal.address)}
              >
                确认删除
              </Button>
            </>
          }
        >
          <AddressSummary address={removal.address} />
          {error && <Notice error>{error}</Notice>}
          <OperationNotice operations={operations} />
        </Overlay>
      )}
    </div>
  )
}
