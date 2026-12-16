import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import PdfPrinter from 'pdfmake';

const font = name => fileURLToPath(new URL('../assets/Inter-' + name + '.ttf', import.meta.url));
const printer = new PdfPrinter({ Inter: { normal: font('Regular'), bold: font('SemiBold') } });

// No tariff hints in input filenames or PDF metadata. All entities are fictional.
const examples = [
	[['Faktura VAT nr TEST/01', 'Sprzedawca: Przykład A    Nabywca: Przykład B',
		'Usługa transportowa    1 × 100,00 PLN', 'Netto 100,00 PLN    VAT 23,00 PLN', 'Do zapłaty: 123,00 PLN']],
	[['Invoice TEST/02', 'Seller: Example A    Buyer: Example B', 'Design services    100.00 EUR', 'Continued on page 2.'],
	 ['Invoice TEST/02', 'Continued from page 1. Amount brought forward: 100.00 EUR', 'Editing services    50.00 EUR', 'Continued on page 3.'],
	 ['Invoice TEST/02', 'Continued from page 2. Net total: 150.00 EUR', 'VAT 23%: 34.50 EUR', 'Total due for this invoice: 184.50 EUR']],
	[['Umowa o świadczenie usług', 'Strony: Przykład A i Przykład B', '§ 1. Wykonawca dostarczy projekt do 31 grudnia 2026 r.',
		'§ 2. Zamawiający zapłaci wynagrodzenie w ciągu 14 dni od odbioru.']],
	[['Service agreement', 'Parties: Example A and Example B', '1. The contractor shall deliver the design by 31 December 2026.',
		'2. The client shall pay the fee within 14 days of acceptance.']],
	[['Wyciąg bankowy', 'Bank Testowy    Rachunek: TEST-05    Listopad 2026', 'Saldo początkowe: 500,00 PLN',
		'04.11   Przelew przychodzący   +200,00 PLN', '05.11   Opłata za konto   −5,00 PLN', 'Saldo końcowe: 695,00 PLN']],
	[['Bank statement', 'Example Bank    Account: TEST-06    November 2026', 'Opening balance: 500.00 EUR',
		'04 Nov   Incoming transfer   +200.00 EUR', '05 Nov   Account fee   −5.00 EUR', 'Closing balance: 695.00 EUR']],
	[['Notatka wewnętrzna', 'Temat: Organizacja archiwum', 'Zespół zakończył porządkowanie dokumentów za listopad.',
		'Teczki przeniesiono do szafy w sali spotkań.']],
	[['Internal memo', 'Subject: Archive organisation', 'The team has finished sorting the November records.',
		'The folders are now in the cabinet in the meeting room.']]
];

export function eightRateInputs() {
	return renderInputs(examples);
}

function renderInputs(samples) {
	return Promise.all(samples.map(async (pages, index) => {
		const content = pages.flatMap(([title, ...lines], i) => [
			{ text: title, bold: true, fontSize: 20, pageBreak: i ? 'before' : undefined },
			...lines.map(text => ({ text, margin: [0, 16, 0, 0] })),
			{ text: (i + 1) + ' / ' + pages.length, margin: [0, 40, 0, 0] }
		]);
		const doc = printer.createPdfKitDocument({ content, defaultStyle: { font: 'Inter' },
			info: { creationDate: new Date('2026-12-16T00:00:00Z') } });
		const data = buffer(doc);
		doc.end();
		return { name: 'sample-0' + (index + 1) + '.pdf', data: await data };
	}));
}

export async function complexRateInputs() {
	const [invoice, polishContract, statement] = [examples[1], examples[2][0], examples[4][0]];
	const englishContract = examples[3][0];
	const secondInvoice = ['Invoice TEST/03', 'Seller: Example A    Buyer: Example B',
		'Translation services    100.00 EUR', 'VAT 23%: 23.00 EUR (equivalent 99.36 PLN)',
		'Currency of payment: EUR', 'Total due: 123.00 EUR'];
	const [mixed, full, partial, copy] = await renderInputs([
		[...invoice, secondInvoice, polishContract, statement],
		[[...polishContract, ...englishContract]],
		[['Service agreement / Umowa o świadczenie usług', ...englishContract.slice(1),
			'3. The contractor shall submit a written progress report every Monday.',
			'4. Any amendment must be signed by both parties.']],
		[secondInvoice]
	]);
	return [mixed, full, partial, copy, { ...copy }];
}
