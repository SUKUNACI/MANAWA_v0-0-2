/**
 * Régression : POST /:paymentId/refund doit transmettre le motif
 * à PaymentsModule.refundPayment sous la forme { reason, metadata }.
 * (Avant le correctif, le motif était passé en simple chaîne et se perdait.)
 */

const request = require('supertest');
const express = require('express');

const mockRefundPayment = jest.fn();

jest.mock('../../config/db', () => ({
  payment: { findUnique: jest.fn() },
}));

jest.mock('../../utils/geniuspay', () => ({
  createPayment: jest.fn(),
}));

jest.mock('../../utils/paymentAudit', () => ({
  logPaymentStatus: jest.fn().mockResolvedValue({}),
}));

jest.mock('../../modules/payments', () =>
  jest.fn().mockImplementation(() => ({ refundPayment: mockRefundPayment }))
);

jest.mock('../../middleware/auth', () => ({
  // Le rôle et l'identité sont lus depuis des en-têtes de test
  requireAuth: (req, res, next) => {
    if (!req.headers['x-test-role']) {
      return res.status(401).json({ error: 'Non authentifié' });
    }
    req.user = { id: 'admin-1', role: req.headers['x-test-role'] };
    next();
  },
  requireRole: (...roles) => (req, res, next) => {
    if (!roles.flat().includes(req.user.role)) {
      return res.status(403).json({ error: 'Accès refusé' });
    }
    next();
  },
}));

const prisma = require('../../config/db');
const paymentsRoute = require('../../routes/payments');

const app = express();
app.use(express.json());
app.use('/api', paymentsRoute);

const paymentId = '550e8400-e29b-41d4-a716-446655440000';

describe('POST /api/:paymentId/refund', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.payment.findUnique.mockResolvedValue({
      id: paymentId,
      status: 'succeeded',
      amount: 10000,
      quote: { id: 'q-1', clientId: 'c-1', professionalId: 'p-1', amount: 10000 },
    });
    mockRefundPayment.mockResolvedValue({ id: paymentId, status: 'refunded' });
  });

  test('passes the reason to refundPayment as { reason, metadata }', async () => {
    const res = await request(app)
      .post(`/api/${paymentId}/refund`)
      .set('x-test-role', 'ADMIN')
      .send({ reason: 'Demande du client' });

    expect(res.status).toBe(200);
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(mockRefundPayment).toHaveBeenCalledWith(paymentId, {
      reason: 'Demande du client',
      metadata: { initiatedBy: 'admin-1' },
    });
  });

  test('rejects a non-admin user', async () => {
    const res = await request(app)
      .post(`/api/${paymentId}/refund`)
      .set('x-test-role', 'CLIENT')
      .send({ reason: 'Test' });

    expect(res.status).toBe(403);
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  test('requires a reason', async () => {
    const res = await request(app)
      .post(`/api/${paymentId}/refund`)
      .set('x-test-role', 'ADMIN')
      .send({});

    expect(res.status).toBe(400);
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  test('returns 400 when the payment is not refundable', async () => {
    mockRefundPayment.mockRejectedValue(new Error('Only succeeded payments can be refunded'));

    const res = await request(app)
      .post(`/api/${paymentId}/refund`)
      .set('x-test-role', 'ADMIN')
      .send({ reason: 'Test' });

    expect(res.status).toBe(400);
  });
});
