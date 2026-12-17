| Operations                                                                                                                                                           | Why                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `getCoinflipTerms`, `getRecentCoinflipRounds`, `createCoinflipOrder`, `placeCoinflipBet`, `cashOutCoinflip`, `reopenCoinflip`, `resolveCoinflip`, `coinflipPresence` | Coinflip tables answer only approved integrations, and their schema still changes. A coinflip order reads through `orders.get`. |

A raw write the SDK doesn't know to be safe to resend (every coinflip write except `coinflipPresence`) is sent once: when
it fails with `outcomeUnknown`, or is aborted after it was sent, it may have taken effect.
