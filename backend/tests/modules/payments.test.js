const PaymentsModule = require('../../modules/payments');
const geniuspay = require('../../utils/geniuspay');

// GeniusPay remplace Stripe : on simule uniquement l'appel de remboursement.
jest.mock('../../utils/geniuspay', () => ({
  refundPayment: jest.fn(),
}));

describe('PaymentsModule', () => {
  let prisma;
  let paymentsModule;

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      booking: {
        findUnique: jest.fn(),
      },
      payment: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        aggregate: jest.fn(),
        count: jest.fn(),
      },
    };

    paymentsModule = new PaymentsModule(prisma);
  });

  describe('getStatuses', () => {
    test('returns all payment statuses (GeniusPay, lowercase)', () => {
      const statuses = paymentsModule.getStatuses();

      expect(statuses.PENDING).toBe('pending');
      expect(statuses.SUCCEEDED).toBe('succeeded');
      expect(statuses.FAILED).toBe('failed');
      expect(statuses.CANCELLED).toBe('cancelled');
      expect(statuses.EXPIRED).toBe('expired');
      expect(statuses.REFUNDED).toBe('refunded');
    });

    test('COMPLETED is a backward-compatible alias of SUCCEEDED', () => {
      const statuses = paymentsModule.getStatuses();

      expect(statuses.COMPLETED).toBe(statuses.SUCCEEDED);
    });
  });

  describe('createPaymentIntent', () => {
    test('creates payment in pending status', async () => {
      prisma.booking.findUnique.mockResolvedValue({
        id: 'booking-1',
        clientId: 'client-1',
      });

      const mockPayment = {
        id: 'payment-1',
        bookingId: 'booking-1',
        status: 'pending',
        amount: 100,
      };
      prisma.payment.create.mockResolvedValue(mockPayment);

      const result = await paymentsModule.createPaymentIntent({
        bookingId: 'booking-1',
        amount: 100,
        currency: 'EUR',
        description: 'Booking payment',
      });

      expect(result.status).toBe('pending');
      expect(prisma.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'pending',
            amount: 100,
          }),
        })
      );
    });

    test('throws error if booking not found', async () => {
      prisma.booking.findUnique.mockResolvedValue(null);

      await expect(
        paymentsModule.createPaymentIntent({
          bookingId: 'invalid',
          amount: 100,
        })
      ).rejects.toThrow('Booking not found');
    });
  });

  describe('processPayment (deprecated, kept for backward compatibility)', () => {
    test('marks the payment as succeeded in a single update', async () => {
      const mockPayment = {
        id: 'payment-1',
        amount: 100,
        currency: 'EUR',
        status: 'pending',
      };
      prisma.payment.findUnique.mockResolvedValue(mockPayment);

      const completedPayment = { ...mockPayment, status: 'succeeded', completedAt: new Date() };
      prisma.payment.update.mockResolvedValue(completedPayment);

      const result = await paymentsModule.processPayment('payment-1', {});

      expect(result.status).toBe('succeeded');
      expect(prisma.payment.update).toHaveBeenCalledTimes(1);
      expect(prisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'payment-1' },
          data: expect.objectContaining({ status: 'succeeded' }),
        })
      );
    });

    test('throws error if payment not found', async () => {
      prisma.payment.findUnique.mockResolvedValue(null);

      await expect(
        paymentsModule.processPayment('missing', {})
      ).rejects.toThrow('Payment not found');
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });
  });

  describe('refundPayment', () => {
    test('refunds a succeeded payment through GeniusPay', async () => {
      const mockPayment = {
        id: 'payment-1',
        status: 'succeeded',
        amount: 100,
        geniuspayRef: 'gp-ref-12345',
      };

      prisma.payment.findUnique.mockResolvedValue(mockPayment);
      geniuspay.refundPayment.mockResolvedValue({ id: 'gp-refund-1' });

      const refundedPayment = {
        ...mockPayment,
        status: 'refunded',
        refundReason: 'Customer request',
        refundedAt: new Date(),
      };
      prisma.payment.update.mockResolvedValue(refundedPayment);

      const result = await paymentsModule.refundPayment('payment-1', {
        reason: 'Customer request',
      });

      expect(result.status).toBe('refunded');
      expect(geniuspay.refundPayment).toHaveBeenCalledWith('gp-ref-12345', 100, 'Customer request');
      expect(prisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'refunded',
            refundReason: 'Customer request',
          }),
        })
      );
    });

    test('throws error if payment not succeeded', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment-1',
        status: 'pending',
      });

      await expect(
        paymentsModule.refundPayment('payment-1', { reason: 'Test' })
      ).rejects.toThrow('Only succeeded payments can be refunded');
      expect(geniuspay.refundPayment).not.toHaveBeenCalled();
    });

    test('throws error if payment has no GeniusPay reference', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment-1',
        status: 'succeeded',
        amount: 100,
        geniuspayRef: null,
      });

      await expect(
        paymentsModule.refundPayment('payment-1', { reason: 'Test' })
      ).rejects.toThrow('Payment has no GeniusPay reference for refund');
      expect(geniuspay.refundPayment).not.toHaveBeenCalled();
    });

    test('handles GeniusPay refund error without updating the payment', async () => {
      prisma.payment.findUnique.mockResolvedValue({
        id: 'payment-1',
        status: 'succeeded',
        amount: 100,
        geniuspayRef: 'gp-ref-12345',
      });
      geniuspay.refundPayment.mockRejectedValue(new Error('GeniusPay refund failed'));

      await expect(
        paymentsModule.refundPayment('payment-1', { reason: 'Test' })
      ).rejects.toThrow('GeniusPay refund failed');
      expect(prisma.payment.update).not.toHaveBeenCalled();
    });
  });

  // Les webhooks de paiement sont gérés par routes/webhooks-geniuspay.js
  // (et testés dans ses propres tests) : plus de handleStripeWebhook ici.

  describe('getDetails', () => {
    test('returns payment with booking details', async () => {
      const mockPayment = {
        id: 'payment-1',
        amount: 100,
        booking: { id: 'booking-1' },
      };

      prisma.payment.findUnique.mockResolvedValue(mockPayment);

      const result = await paymentsModule.getDetails('payment-1');

      expect(result).toEqual(mockPayment);
    });
  });

  describe('getMetrics', () => {
    test('returns payment metrics', async () => {
      prisma.payment.aggregate
        .mockResolvedValueOnce({
          _sum: { amount: 5000 },
          _count: { id: 50 },
        })
        .mockResolvedValueOnce({
          _sum: { amount: 300 },
        });

      prisma.payment.count.mockResolvedValue(5);

      const result = await paymentsModule.getMetrics({});

      expect(result.totalAmount).toBe(5000);
      expect(result.completedCount).toBe(50);
      expect(result.failedCount).toBe(5);
      expect(result.refundedAmount).toBe(300);
    });
  });
});
