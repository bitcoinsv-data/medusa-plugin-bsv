import BsvBase from "../core/bsv-base"
import { BsvOptions, PaymentProviderKeys } from "../types"

class BsvProviderService extends BsvBase {
  static identifier = PaymentProviderKeys.BSV

  constructor(container, options: BsvOptions) {
    super(container, options)
  }
}

export default BsvProviderService
