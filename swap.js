import './polyfill.js';
import { StonApiClient } from '@ston-fi/api';
import { Address } from '@ton/ton';
import { Client, dexFactory } from '@ston-fi/sdk';

const TOKENS = {
  GRAM: { label: 'GRAM', decimals: 9, candidates: ['ton', 'EQCM3B12QK1e4yZSf8GtBRT0aLMNyEsBc_DhVfRRtOEffLez'] },
  USDT: { label: 'USDT', decimals: 6, candidates: ['EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'] }
};

// Ограничения тестовой версии (в единицах отдаваемой монеты)
const LIMITS = { GRAM: '0.5', USDT: '1' };
// Сколько GRAM должно остаться на балансе после обмена (на комиссии сети)
const GRAM_RESERVE = 0.3;
const SLIPPAGE = '0.01';
// Максимум TON, который может быть приложен к транзакции сверх суммы обмена (на комиссии), в нанотонах
const MAX_GAS_ATTACH = 500000000n;
const JETTON_TRANSFER_OP = 0x0f8a7ea5;

function parseUnits(text, decimals) {
  const s = String(text).trim();
  if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') return null;
  const parts = s.split('.');
  const frac = ((parts[1] || '') + '0'.repeat(decimals)).slice(0, decimals);
  const digits = ((parts[0] || '0') + frac).replace(/^0+/, '');
  return digits || '0';
}

function formatUnits(units, decimals, maxFrac) {
  let s = String(units).replace(/^0+/, '') || '0';
  while (s.length <= decimals) s = '0' + s;
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).slice(0, maxFrac === undefined ? decimals : maxFrac).replace(/0+$/, '');
  return frac ? whole + '.' + frac : whole;
}

function sameAddress(a, b) {
  try {
    return Address.parse(String(a)).equals(Address.parse(String(b)));
  } catch (e) {
    return false;
  }
}

function toMessage(txParams) {
  return {
    address: txParams.to.toString(),
    amount: txParams.value.toString(),
    payload: txParams.body ? txParams.body.toBoc().toString('base64') : undefined
  };
}

function verifyJettonTransfer(body, expectedAmount, routerAddress) {
  if (!body) throw new Error('Пустое содержимое транзакции, обмен остановлен');
  const slice = body.beginParse();
  const op = slice.loadUint(32);
  slice.loadUint(64);
  const amount = slice.loadCoins();
  const destination = slice.loadAddress();
  if (op !== JETTON_TRANSFER_OP) throw new Error('Это не перевод токена, обмен остановлен');
  if (amount !== BigInt(expectedAmount)) throw new Error('Сумма перевода токена не совпала, обмен остановлен');
  if (!destination || !sameAddress(destination, routerAddress)) throw new Error('Токены идут не на роутер STON.fi, обмен остановлен');
}

function verifyAttachedGas(value, offerUnits, withOffer) {
  const total = BigInt(value);
  const offer = BigInt(offerUnits);
  const gas = withOffer ? total - offer : total;
  if (gas < 0n || gas > MAX_GAS_ATTACH) throw new Error('Сумма комиссии в транзакции выходит за допустимые пределы, обмен остановлен');
}

async function simulate(apiClient, fromTok, toTok, offerUnits) {
  let lastError = null;
  for (const offerAddress of fromTok.candidates) {
    for (const askAddress of toTok.candidates) {
      try {
        return await apiClient.simulateSwap({
          offerAddress,
          askAddress,
          offerUnits,
          slippageTolerance: SLIPPAGE
        });
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw new Error('STON.fi не вернул курс: ' + (lastError && lastError.message ? lastError.message : 'нет ответа'));
}

async function prepare(options, deps) {
  const fromTok = TOKENS[options.from];
  const toTok = TOKENS[options.to];
  if (!fromTok || !toTok || options.from === options.to) {
    throw new Error('Реальный обмен доступен только для пары GRAM ⇄ USDT');
  }
  if (!options.walletAddress) throw new Error('Сначала подключи кошелёк');

  const offerUnits = parseUnits(options.amountText, fromTok.decimals);
  if (!offerUnits || offerUnits === '0') throw new Error('Введи корректную сумму');

  const limitUnits = parseUnits(LIMITS[options.from], fromTok.decimals);
  if (BigInt(offerUnits) > BigInt(limitUnits)) {
    throw new Error('Лимит тестовой версии: не больше ' + LIMITS[options.from] + ' ' + fromTok.label + ' за один обмен');
  }
  if (options.from === 'GRAM' && typeof options.balanceGram === 'number') {
    const need = Number(formatUnits(offerUnits, 9)) + GRAM_RESERVE;
    if (options.balanceGram < need) {
      throw new Error('Не хватает GRAM: нужно сумма + ' + GRAM_RESERVE + ' на комиссии сети (нужно ' + need.toFixed(4) + ', есть ' + options.balanceGram.toFixed(4) + ')');
    }
  }

  const apiClient = (deps && deps.apiClient) || new StonApiClient();
  const tonClient = (deps && deps.tonClient) || new Client({ endpoint: 'https://toncenter.com/api/v2/jsonRPC', stonApiClient: apiClient });

  const sim = await simulate(apiClient, fromTok, toTok, offerUnits);
  if (!sim || !sim.askUnits || !sim.minAskUnits || !sim.router) throw new Error('В ответе STON.fi нет нужных данных');
  if (BigInt(sim.offerUnits) !== BigInt(offerUnits)) throw new Error('STON.fi вернул другую сумму, обмен остановлен');

  const dex = dexFactory(sim.router);
  const router = tonClient.open(dex.Router.create(sim.router.address));
  const proxyTon = dex.pTON.create(sim.router.ptonMasterAddress);

  let txParams;
  let expectedTo;
  if (options.from === 'GRAM') {
    // Отправка TON: получатель транзакции это pTON-кошелёк роутера STON.fi
    if (!sameAddress(sim.offerJettonWallet, sim.router.ptonWalletAddress)) {
      throw new Error('Адреса в ответе STON.fi не совпадают, обмен остановлен');
    }
    expectedTo = sim.router.ptonWalletAddress;
    txParams = await router.getSwapTonToJettonTxParams({
      userWalletAddress: options.walletAddress,
      proxyTon,
      offerAmount: sim.offerUnits,
      minAskAmount: sim.minAskUnits,
      askJettonAddress: sim.askAddress,
      askJettonWalletAddress: sim.askJettonWallet,
      offerJettonWalletAddress: sim.offerJettonWallet
    });
    verifyAttachedGas(txParams.value, offerUnits, true);
  } else {
    // Отправка USDT: получатель транзакции это USDT-кошелёк самого пользователя
    const userJettonWallet = await apiClient.getJettonWalletAddress({
      jettonAddress: sim.offerAddress,
      ownerAddress: options.walletAddress
    });
    expectedTo = userJettonWallet;
    txParams = await router.getSwapJettonToTonTxParams({
      userWalletAddress: options.walletAddress,
      offerJettonAddress: sim.offerAddress,
      offerJettonWalletAddress: userJettonWallet,
      offerAmount: sim.offerUnits,
      minAskAmount: sim.minAskUnits,
      proxyTon,
      askJettonWalletAddress: sim.askJettonWallet
    });
  }
  if (options.from === 'USDT') {
    verifyJettonTransfer(txParams.body, offerUnits, sim.router.address);
    verifyAttachedGas(txParams.value, offerUnits, false);
  }
  if (!sameAddress(txParams.to, expectedTo)) {
    throw new Error('Получатель транзакции не совпал с ожидаемым, обмен остановлен');
  }

  const message = toMessage(txParams);
  const spendGram = formatUnits(message.amount, 9, 4);
  const lines = [
    'Обмен: ' + formatUnits(offerUnits, fromTok.decimals) + ' ' + fromTok.label + ' → примерно ' + formatUnits(sim.askUnits, toTok.decimals, 6) + ' ' + toTok.label,
    'Минимум к получению: ' + formatUnits(sim.minAskUnits, toTok.decimals, 6) + ' ' + toTok.label + ' (проскальзывание ' + (Number(SLIPPAGE) * 100) + '%)',
    'Спишется из кошелька: до ' + spendGram + ' GRAM' + (options.from === 'GRAM' ? ' (сумма обмена + комиссия сети, излишек вернётся)' : ' (комиссия сети, излишек вернётся)'),
    'Сервис: STON.fi DEX v' + sim.router.majorVersion + '.' + sim.router.minorVersion,
    options.from === 'USDT'
      ? 'Транзакция идёт с твоего USDT-кошелька: ' + message.address
      : 'Адрес получателя транзакции: ' + message.address
  ];
  if (options.from === 'USDT') {
    lines.push('Токены получает роутер STON.fi: ' + sim.router.address);
  }

  return {
    message,
    validUntil: Math.floor(Date.now() / 1000) + 300,
    quote: { askUnits: sim.askUnits, minAskUnits: sim.minAskUnits, priceImpact: sim.priceImpact },
    summaryText: lines.join('\n')
  };
}

window.SynSwap = {
  version: '1',
  limits: LIMITS,
  prepare: (options) => prepare(options),
  _prepare: prepare,
  _toMessage: toMessage,
  _verifyJettonTransfer: verifyJettonTransfer,
  _verifyAttachedGas: verifyAttachedGas,
  _parseUnits: parseUnits,
  _formatUnits: formatUnits
};
window.SynSwap.USDT_ADDRESS = TOKENS.USDT.candidates[0];
window.SynSwap.getJettonBalance = async function (walletAddress, assetAddress) {
  try {
    const asset = await new StonApiClient().getWalletAsset({ walletAddress, assetAddress });
    return asset && asset.balance ? String(asset.balance) : '0';
  } catch (error) {
    if (/404/.test(String(error && (error.message || error.status || error.statusCode)))) return '0';
    throw error;
  }
};
