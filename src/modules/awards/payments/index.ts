import { awardsConfig } from "../config";
import { PaystackGateway } from "./paystack";
import { GatewayNotConfiguredError, PaymentGateway } from "./types";

export * from "./types";

/**
 * The one place that decides which gateway the awards use. To add Korapay or
 * Flutterwave: write an adapter that implements PaymentGateway (see
 * paystack.ts), add a case here, and set AWARDS_PAYMENT_GATEWAY plus that
 * gateway's keys. Order and vote code stays the same.
 */
export function getGateway(name: string = awardsConfig.gateway): PaymentGateway {
  switch (name) {
    case "paystack":
      return new PaystackGateway(awardsConfig.paystack.secretKey);
    default:
      throw new GatewayNotConfiguredError(`Unknown payment gateway "${name}" (check AWARDS_PAYMENT_GATEWAY)`);
  }
}
