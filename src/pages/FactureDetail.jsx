import { useEffect, useState } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import { supabase } from '../lib/supabaseClient'
import { useAuth } from '../context/AuthContext'
import { formatEUR, formatDate, computeCreditImpot, INVOICE_TYPE_LABELS, PAYMENT_METHOD_LABELS } from '../lib/calc'
import { downloadDocumentPDF, getDocumentPDFBase64 } from '../lib/pdfGenerator'
import StatusStamp from '../components/StatusStamp'

export default function FactureDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { business } = useAuth()
  const [invoice, setInvoice] = useState(null)
  const [client, setClient] = useState(null)
  const [items, setItems] = useState([])
  const [depositAmount, setDepositAmount] = useState('')
  const [deductedInvoice, setDeductedInvoice] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sendingEmail, setSendingEmail] = useState(false)
  const [emailStatus, setEmailStatus] = useState('')

  useEffect(() => {
    load()
  }, [id])

  async function load() {
    const { data: inv } = await supabase.from('invoices').select('*, clients(*)').eq('id', id).single()
    if (!inv) return
    setInvoice(inv)
    setClient(inv.clients)
    setDepositAmount(inv.deposit_requested > 0 ? inv.deposit_requested : Math.round(inv.total_ttc * 0.3 * 100) / 100)
    const { data: its } = await supabase.from('invoice_items').select('*').eq('invoice_id', id).order('position')
    setItems(its || [])

    if (inv.invoice_type === 'solde' && inv.quote_id) {
      const { data: acomptes } = await supabase
        .from('invoices')
        .select('number, total_ttc')
        .eq('quote_id', inv.quote_id)
        .eq('invoice_type', 'acompte')
      if (acomptes && acomptes.length > 0) {
        setDeductedInvoice({
          number: acomptes.map((a) => a.number).join(', '),
          total_ttc: acomptes.reduce((sum, a) => sum + Number(a.total_ttc), 0),
        })
      }
    }
  }

  function buildPdfDoc() {
    const pdfTypeLabel = {
      acompte: "FACTURE D'ACOMPTE",
      solde: 'FACTURE DE SOLDE',
      standalone: 'FACTURE',
    }[invoice.invoice_type] || 'FACTURE'

    return {
      type: pdfTypeLabel,
      number: invoice.number,
      issue_date: invoice.issue_date,
      due_date: invoice.status === 'paid' ? null : invoice.due_date,
      is_paid: invoice.status === 'paid',
      paid_at: invoice.paid_at,
      payment_method: invoice.payment_method,
      business,
      client,
      items,
      subtotal_ht: invoice.subtotal_ht,
      tva_amount: invoice.tva_amount,
      total_ttc: invoice.total_ttc,
      discount_type: invoice.discount_type,
      discount_value: invoice.discount_value,
      discount_amount: invoice.discount_amount,
      deposit_requested: invoice.invoice_type === 'standalone' ? invoice.deposit_requested : 0,
      deducted_invoice: deductedInvoice,
      tax_credit_eligible: invoice.tax_credit_eligible,
      notes: invoice.notes,
    }
  }

  async function handleDownloadPDF() {
    await downloadDocumentPDF(buildPdfDoc())
  }

  async function handleDelete() {
    const confirmMsg = invoice.status === 'paid'
      ? 'Cette facture est marquée comme payée. La supprimer effacera aussi son historique de paiement. Continuer ?'
      : 'Supprimer définitivement cette facture ? Cette action est irréversible.'
    if (!confirm(confirmMsg)) return

    setBusy(true)
    try {
      const { error: deleteError } = await supabase.from('invoices').delete().eq('id', id)
      if (deleteError) throw deleteError
      navigate('/factures')
    } catch (err) {
      alert(err.message)
      setBusy(false)
    }
  }

  async function handleDuplicate() {
    setBusy(true)
    try {
      const number = `F-${String(business.invoice_next_number).padStart(4, '0')}`
      const dueDate = new Date()
      dueDate.setDate(dueDate.getDate() + 30)

      const { data: newInvoice, error: invError } = await supabase
        .from('invoices')
        .insert({
          business_id: business.id,
          client_id: client.id,
          number,
          invoice_type: 'standalone',
          due_date: dueDate.toISOString().slice(0, 10),
          notes: invoice.notes,
          tax_credit_eligible: invoice.tax_credit_eligible,
          subtotal_ht: invoice.subtotal_ht,
          tva_amount: invoice.tva_amount,
          total_ttc: invoice.total_ttc,
          discount_type: invoice.discount_type,
          discount_value: invoice.discount_value,
          discount_amount: invoice.discount_amount,
        })
        .select()
        .single()
      if (invError) throw invError

      const itemsPayload = items.map((it, i) => ({
        invoice_id: newInvoice.id,
        description: it.description,
        quantity: it.quantity,
        unit_price: it.unit_price,
        tva_rate: it.tva_rate,
        position: i,
      }))
      await supabase.from('invoice_items').insert(itemsPayload)
      await supabase.from('businesses').update({ invoice_next_number: business.invoice_next_number + 1 }).eq('id', business.id)

      navigate(`/factures/${newInvoice.id}`)
    } catch (err) {
      alert(err.message)
    } finally {
      setBusy(false)
    }
  }

  async function handleSendEmail(isReminder = false) {
    if (!client.email) {
      setEmailStatus("Ce client n'a pas d'adresse email enregistrée.")
      return
    }
    setSendingEmail(true)
    setEmailStatus('')
    try {
      const docData = buildPdfDoc()
      const { base64, filename } = await getDocumentPDFBase64(docData)

      const docLabel = INVOICE_TYPE_LABELS[invoice.invoice_type] || 'Facture'
      const remaining = Number(invoice.total_ttc) - Number(invoice.deposit_paid || 0)
      const isPaid = invoice.status === 'paid'
      const paymentLine = !isPaid && invoice.stripe_payment_link_url
        ? `<p><a href="${invoice.stripe_payment_link_url}" style="display:inline-block; background:#2F6F5E; color:#fff; padding:10px 18px; border-radius:6px; text-decoration:none;">Payer en ligne</a></p>`
        : ''

      const html = isReminder
        ? `
        <div style="font-family: Arial, sans-serif; color: #1B2A4A; max-width: 560px;">
          <h2 style="color: #C1502E;">Rappel — ${docLabel} ${invoice.number} impayée</h2>
          <p>Bonjour ${client.name},</p>
          <p>Sauf erreur de notre part, la ${docLabel.toLowerCase()} ${invoice.number} d'un montant de
          <strong>${formatEUR(remaining)}</strong> reste à ce jour impayée
          ${invoice.due_date ? `(échéance dépassée depuis le ${formatDate(invoice.due_date)})` : ''}.
          Merci de bien vouloir procéder au règlement dans les meilleurs délais.</p>
          ${paymentLine}
          <p>N'hésitez pas à nous contacter si un règlement a déjà été effectué de votre côté.</p>
          <p>Cordialement,<br/>${business.name}</p>
        </div>
      `
        : `
        <div style="font-family: Arial, sans-serif; color: #1B2A4A; max-width: 560px;">
          <h2 style="color: #21503F;">${docLabel} ${invoice.number} — ${business.name}</h2>
          <p>Bonjour ${client.name},</p>
          <p>Veuillez trouver ci-joint votre ${docLabel.toLowerCase()} d'un montant de <strong>${formatEUR(invoice.total_ttc)}</strong>
          ${!isPaid && invoice.due_date ? `, à régler avant le ${formatDate(invoice.due_date)}` : ''}.</p>
          ${isPaid ? `<p>Cette facture a déjà été réglée : aucun paiement n'est à effectuer.</p>` : ''}
          ${paymentLine}
          <p>Cordialement,<br/>${business.name}</p>
        </div>
      `

      const res = await fetch('/api/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: client.email,
          toName: client.name,
          subject: isReminder ? `Rappel — ${docLabel} ${invoice.number} impayée` : `${docLabel} ${invoice.number} — ${business.name}`,
          htmlContent: html,
          senderName: business.name,
          senderEmail: business.email,
          attachment: { name: filename, content: base64 },
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Erreur lors de l'envoi")

      if (invoice.status === 'draft') {
        await supabase.from('invoices').update({ status: 'sent' }).eq('id', id)
        setInvoice((inv) => ({ ...inv, status: 'sent' }))
      }
      if (isReminder) {
        const patch = { last_reminder_sent_at: new Date().toISOString(), reminder_count: (invoice.reminder_count || 0) + 1 }
        await supabase.from('invoices').update(patch).eq('id', id)
        setInvoice((inv) => ({ ...inv, ...patch }))
      }
      setEmailStatus(isReminder ? 'Relance envoyée avec succès.' : 'Email envoyé avec succès.')
    } catch (err) {
      setEmailStatus(`Erreur : ${err.message}`)
    } finally {
      setSendingEmail(false)
    }
  }

  async function generatePaymentLink(amount) {
    setError('')
    if (!amount || amount <= 0) {
      setError('Montant invalide.')
      return
    }
    setBusy(true)
    try {
      const isFullPayment = amount >= invoice.total_ttc - (invoice.deposit_paid || 0) - 0.01
      const res = await fetch('/api/create-payment-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount,
          description: `${isFullPayment ? 'Paiement' : 'Acompte'} — Facture ${invoice.number}`,
          invoiceNumber: invoice.number,
          invoiceId: invoice.id,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Erreur lors de la création du lien de paiement')

      await supabase
        .from('invoices')
        .update({ deposit_requested: amount, stripe_payment_link_url: data.url })
        .eq('id', id)

      setInvoice((inv) => ({ ...inv, deposit_requested: amount, stripe_payment_link_url: data.url }))
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  async function markDepositPaid() {
    setBusy(true)
    await supabase
      .from('invoices')
      .update({ deposit_paid: invoice.deposit_requested, status: 'partially_paid' })
      .eq('id', id)
    await supabase.from('payments').insert({ invoice_id: id, amount: invoice.deposit_requested, type: 'deposit' })
    setInvoice((inv) => ({ ...inv, deposit_paid: inv.deposit_requested, status: 'partially_paid' }))
    setBusy(false)
  }

  async function markFullyPaid() {
    setBusy(true)
    const paidAt = new Date().toISOString().slice(0, 10)
    await supabase.from('invoices').update({ status: 'paid', paid_at: paidAt }).eq('id', id)
    setInvoice((inv) => ({ ...inv, status: 'paid', paid_at: paidAt }))
    setBusy(false)
  }

  function copyLink() {
    navigator.clipboard.writeText(invoice.stripe_payment_link_url)
  }

  if (!invoice || !client) return <p>Chargement…</p>

  const remaining = invoice.total_ttc - (invoice.deposit_paid || 0)

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>{INVOICE_TYPE_LABELS[invoice.invoice_type] || 'Facture'} {invoice.number}</h1>
          {deductedInvoice && (
            <div className="muted">Déduit de la facture d'acompte {deductedInvoice.number} ({formatEUR(deductedInvoice.total_ttc)})</div>
          )}
        </div>
        <StatusStamp status={invoice.status} />
      </header>

      <section className="panel doc-summary">
        <div>
          <strong>{client.name}</strong>
          <div className="muted">{client.address} {client.postal_code} {client.city}</div>
        </div>
        <div className="doc-meta">
          <div>Émise le {formatDate(invoice.issue_date)}</div>
          {invoice.status === 'paid' ? (
            <div>
              Réglée{invoice.paid_at ? ` le ${formatDate(invoice.paid_at)}` : ''}
              {PAYMENT_METHOD_LABELS[invoice.payment_method] ? ` (${PAYMENT_METHOD_LABELS[invoice.payment_method]})` : ''}
            </div>
          ) : (
            invoice.due_date && <div>Échéance {formatDate(invoice.due_date)}</div>
          )}
        </div>
      </section>

      <section className="panel">
        <table className="data-table">
          <thead><tr><th>Description</th><th>Qté</th><th>PU</th><th>Total</th></tr></thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.id}>
                <td>{it.description}</td>
                <td>{it.quantity}</td>
                <td>{formatEUR(it.unit_price)}</td>
                <td>{formatEUR(it.quantity * it.unit_price)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="totals-box">
          {invoice.discount_amount > 0 && (
            <div>
              <span>Réduction {invoice.discount_type === 'percent' ? `(${invoice.discount_value}%)` : ''}</span>
              <span>- {formatEUR(invoice.discount_amount)}</span>
            </div>
          )}
          <div className="total-ttc"><span>Total TTC</span><span>{formatEUR(invoice.total_ttc)}</span></div>
          {invoice.deposit_paid > 0 && (
            <div><span>Reste à payer</span><span>{formatEUR(remaining)}</span></div>
          )}
        </div>

        {invoice.tax_credit_eligible && (
          <div className="form-info" style={{ marginTop: 14 }}>
            Éligible au crédit d'impôt Services à la Personne (50%) — crédit estimé {formatEUR(computeCreditImpot(invoice.total_ttc))}, reste à charge réel {formatEUR(invoice.total_ttc - computeCreditImpot(invoice.total_ttc))}.
          </div>
        )}
      </section>

      <section className="panel action-row">
        <button className="btn-secondary" onClick={handleDownloadPDF}>Télécharger le PDF</button>
        <Link to={`/factures/${id}/modifier`} className="btn-secondary">Modifier</Link>
        <button className="btn-secondary" disabled={busy} onClick={handleDuplicate}>Dupliquer</button>
        <button className="btn-secondary" disabled={sendingEmail} onClick={() => handleSendEmail(false)}>
          {sendingEmail ? 'Envoi…' : 'Envoyer par email'}
        </button>
        {invoice.status === 'overdue' && (
          <button className="btn-primary" disabled={sendingEmail} onClick={() => handleSendEmail(true)}>
            {sendingEmail ? 'Envoi…' : 'Relancer par email'}
          </button>
        )}
      </section>

      {invoice.last_reminder_sent_at && (
        <section className="panel">
          <p className="muted" style={{ margin: 0 }}>
            Dernière relance envoyée le {formatDate(invoice.last_reminder_sent_at)}
            {invoice.reminder_count > 1 ? ` (${invoice.reminder_count} relances au total)` : ''}.
          </p>
        </section>
      )}

      {emailStatus && (
        <section className="panel">
          <p className={emailStatus.startsWith('Erreur') ? 'form-error' : 'form-info'} style={{ margin: 0 }}>{emailStatus}</p>
        </section>
      )}

      <section className="panel">
        <h2 className="section-title" style={{ marginTop: 0 }}>Paiement de la facture en ligne</h2>
        {invoice.status === 'paid' ? (
          <p className="empty-state">Facture entièrement réglée.</p>
        ) : (
          <>
            <p className="muted" style={{ marginBottom: 12 }}>
              Génère un lien pour que le client règle la totalité restante ({formatEUR(invoice.total_ttc - (invoice.deposit_paid || 0))}) en une fois.
            </p>
            <button
              className="btn-primary"
              disabled={busy}
              onClick={() => generatePaymentLink(invoice.total_ttc - (invoice.deposit_paid || 0))}
            >
              Générer le lien de paiement complet
            </button>

            {error && <div className="form-error" style={{ marginTop: 12 }}>{error}</div>}
          </>
        )}
      </section>

      {invoice.status !== 'paid' && (
        <section className="panel">
          <h2 className="section-title">Demander un acompte</h2>
          <p className="muted" style={{ marginBottom: 12 }}>
            Génère un lien pour que le client règle uniquement un acompte, le reste étant à facturer plus tard.
          </p>
          <div className="action-row">
            <button className="btn-secondary" disabled={busy} onClick={() => generatePaymentLink(Math.round(invoice.total_ttc * 0.3 * 100) / 100)}>
              Acompte 30% ({formatEUR(invoice.total_ttc * 0.3)})
            </button>
            <button className="btn-secondary" disabled={busy} onClick={() => generatePaymentLink(Math.round(invoice.total_ttc * 0.5 * 100) / 100)}>
              Acompte 50% ({formatEUR(invoice.total_ttc * 0.5)})
            </button>
          </div>

          <div className="form-grid" style={{ marginTop: 16 }}>
            <label>
              Ou un montant personnalisé (€)
              <input type="number" min="0" step="0.01" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} />
            </label>
            <div className="deposit-actions">
              <button className="btn-secondary" disabled={busy} onClick={() => generatePaymentLink(Number(depositAmount))}>
                Générer ce montant
              </button>
            </div>
          </div>
        </section>
      )}

      {invoice.stripe_payment_link_url && (
        <section className="panel">
          <h2 className="section-title">Lien actif à envoyer au client</h2>
          <div className="payment-link-box">
            <input readOnly value={invoice.stripe_payment_link_url} />
            <button className="btn-secondary" onClick={copyLink}>Copier</button>
          </div>
          <p className="muted">
            Montant demandé : {formatEUR(invoice.deposit_requested)}. Générer un nouveau lien (ci-dessus) remplace celui-ci.
          </p>

          {invoice.status !== 'paid' && (
            <div className="action-row">
              {invoice.deposit_requested > 0 && invoice.deposit_paid === 0 && (
                <button className="btn-secondary" disabled={busy} onClick={markDepositPaid}>Marquer ce montant comme reçu</button>
              )}
              <button className="btn-primary" disabled={busy} onClick={markFullyPaid}>Marquer la facture comme soldée</button>
            </div>
          )}
        </section>
      )}

      <section className="panel">
        <h2 className="section-title" style={{ marginTop: 0 }}>Zone dangereuse</h2>
        <p className="muted" style={{ marginBottom: 12 }}>Cette action est irréversible.</p>
        <button className="btn-secondary" style={{ borderColor: 'var(--red)', color: 'var(--red)' }} disabled={busy} onClick={handleDelete}>
          Supprimer cette facture
        </button>
      </section>
    </div>
  )
}
