import { useState, useMemo, useEffect } from "react";
import { useParams, Link } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import Barcode from "react-barcode";
import { MainLayout } from "@/components/layout/MainLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { 
  ArrowLeft, 
  Search, 
  Book, 
  BookOpen, 
  Headphones, 
  Filter,
  CheckCircle2,
  XCircle,
  Clock,
  AlertTriangle,
  Truck,
  ChevronDown,
  ChevronUp,
  X,
  History,
  ChevronRight,
  ArrowLeftCircle,
  Printer,
  Pencil,
  Check,
  MapPin,
  CreditCard,
  Settings2,
} from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { librariesApi, bookCopiesApi, type LibraryResourceStats } from "@/lib/api";
import { SearchAttributesFilter } from "@/components/SearchAttributesFilter";
import type { BookCopy, Circulation } from "@shared/schema";
import { formatIsbn } from "@/lib/isbn";
import { useCurrency } from "@/lib/useCurrency";
import { format } from "date-fns";

const FORMAT_OPTIONS = [
  { value: "", label: "All Formats" },
  { value: "PHYSICAL", label: "Physical Books" },
  { value: "EBOOK", label: "E-Books" },
  { value: "AUDIOBOOK", label: "Audiobooks" },
];

const STATUS_OPTIONS = [
  { value: "", label: "All Statuses" },
  { value: "AVAILABLE", label: "Has Available" },
  { value: "CHECKED_OUT", label: "Has Checked Out" },
  { value: "RESERVED", label: "Has Reserved" },
  { value: "DAMAGED", label: "Has Damaged" },
  { value: "LOST", label: "Has Lost" },
  { value: "IN_TRANSIT", label: "Has In Transit" },
  { value: "ALL_ISSUED", label: "All Copies Issued" },
];

const LIBRARY_RESOURCES_PAGE_SIZE = 50;

type StatusFilter = "all" | "AVAILABLE" | "CHECKED_OUT" | "RESERVED" | "DAMAGED" | "LOST" | "IN_TRANSIT";

function ResourceCard({ 
  resource,
  onStatClick,
}: { 
  resource: LibraryResourceStats;
  onStatClick: (resource: LibraryResourceStats, statusFilter: StatusFilter) => void;
}) {
  const formatIcon = {
    PHYSICAL: Book,
    EBOOK: BookOpen,
    AUDIOBOOK: Headphones,
  }[resource.format] || Book;
  
  const FormatIcon = formatIcon;
  const searchAttributes = resource.searchAttributes ?? [];

  return (
    <Card className="hover:shadow-md transition-shadow" data-testid={`resource-card-${resource.bookId}`}>
      <CardContent className="pt-6">
        <div className="flex gap-4">
          <div className="flex-shrink-0 w-16 h-20 bg-muted rounded-md flex items-center justify-center">
            {resource.coverUrl ? (
              <img
                src={resource.coverUrl}
                alt={resource.title}
                className="h-20 w-16 object-cover rounded-md border"
              />
            ) : (
              <FormatIcon className="h-8 w-8 text-muted-foreground" />
            )}
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="font-semibold text-lg truncate" data-testid={`resource-title-${resource.bookId}`}>
              {resource.title}
            </h3>
            <p className="text-sm text-muted-foreground truncate" data-testid={`resource-author-${resource.bookId}`}>
              {resource.author}
            </p>
            <div className="flex flex-wrap gap-2 mt-2">
              <Badge variant="outline" className="text-xs font-mono">
                {formatIsbn(resource.isbn)}
              </Badge>
              <Badge variant="secondary" className="text-xs">
                {resource.category}
              </Badge>
              <Badge variant="outline" className="text-xs capitalize">
                {resource.format.toLowerCase()}
              </Badge>
            </div>
            {searchAttributes.length > 0 && (
              <div
                className="flex flex-wrap items-center gap-1 mt-1.5"
                data-testid={`resource-attributes-${resource.bookId}`}
              >
                <span className="text-xs text-muted-foreground mr-1">
                  Search Attributes:
                </span>
                {searchAttributes.map((attribute) => (
                  <Badge
                    key={attribute.attributeValueId}
                    variant="secondary"
                    className="text-[10px] font-normal px-1.5 py-0 h-4"
                    data-testid={`badge-library-resource-attr-${resource.bookId}-${attribute.attributeValueId}`}
                  >
                    {attribute.attributeValue}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </div>
        
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-7 gap-2 mt-4 pt-4 border-t">
          <CopyStat
            label="Total"
            value={resource.totalCopies}
            icon={Book}
            variant="default"
            testId={`stat-total-${resource.bookId}`}
            onClick={() => onStatClick(resource, "all")}
          />
          <CopyStat
            label="Available"
            value={resource.available}
            icon={CheckCircle2}
            variant={resource.available > 0 ? "success" : "muted"}
            testId={`stat-available-${resource.bookId}`}
            onClick={() => onStatClick(resource, "AVAILABLE")}
          />
          <CopyStat
            label="Issued"
            value={resource.checkedOut}
            icon={XCircle}
            variant={resource.checkedOut > 0 ? "info" : "muted"}
            testId={`stat-issued-${resource.bookId}`}
            onClick={() => onStatClick(resource, "CHECKED_OUT")}
          />
          <CopyStat
            label="Reserved"
            value={resource.reserved}
            icon={Clock}
            variant={resource.reserved > 0 ? "warning" : "muted"}
            testId={`stat-reserved-${resource.bookId}`}
            onClick={() => onStatClick(resource, "RESERVED")}
          />
          <CopyStat
            label="Damaged"
            value={resource.damaged}
            icon={AlertTriangle}
            variant={resource.damaged > 0 ? "danger" : "muted"}
            testId={`stat-damaged-${resource.bookId}`}
            onClick={() => onStatClick(resource, "DAMAGED")}
          />
          <CopyStat
            label="Lost"
            value={resource.lost}
            icon={AlertTriangle}
            variant={resource.lost > 0 ? "danger" : "muted"}
            testId={`stat-lost-${resource.bookId}`}
            onClick={() => onStatClick(resource, "LOST")}
          />
          <CopyStat
            label="In Transit"
            value={resource.inTransit}
            icon={Truck}
            variant={resource.inTransit > 0 ? "info" : "muted"}
            testId={`stat-transit-${resource.bookId}`}
            onClick={() => onStatClick(resource, "IN_TRANSIT")}
          />
        </div>
      </CardContent>
    </Card>
  );
}

function CopyStat({ 
  label, 
  value, 
  icon: Icon, 
  variant,
  testId,
  onClick,
}: { 
  label: string; 
  value: number; 
  icon: React.ComponentType<{ className?: string }>;
  variant: "default" | "success" | "warning" | "danger" | "info" | "muted";
  testId: string;
  onClick?: () => void;
}) {
  const variantStyles = {
    default: "text-foreground",
    success: "text-green-600",
    warning: "text-amber-600",
    danger: "text-red-600",
    info: "text-blue-600",
    muted: "text-muted-foreground",
  };

  return (
    <button 
      type="button"
      onClick={onClick}
      className="flex flex-col items-center p-2 rounded-lg bg-muted/50 hover:bg-muted transition-colors cursor-pointer" 
      data-testid={testId}
    >
      <Icon className={`h-4 w-4 ${variantStyles[variant]}`} />
      <span className={`text-lg font-bold ${variantStyles[variant]}`}>{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </button>
  );
}

function getStatusBadgeVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "AVAILABLE": return "default";
    case "CHECKED_OUT": return "secondary";
    case "RESERVED": return "outline";
    case "DAMAGED":
    case "LOST": return "destructive";
    case "IN_TRANSIT": return "secondary";
    default: return "outline";
  }
}

type CardSize = 'A6' | 'A7' | 'A5' | 'custom';

interface CatalogCardData {
  title: string;
  author: string;
  isbn: string;
  publisher?: string;
  publishedYear?: number;
  category: string;
  ssn: string;
  barcode: string;
  shelfLocation?: string;
  acquisitionDate?: string;
  copyNumber?: number;
}

const CARD_SIZES: Record<CardSize, { width: string; height: string; label: string }> = {
  A6: { width: '105mm', height: '148mm', label: 'A6 (105×148mm)' },
  A7: { width: '74mm', height: '105mm', label: 'A7 (74×105mm)' },
  A5: { width: '148mm', height: '210mm', label: 'A5 (148×210mm)' },
  custom: { width: '100mm', height: '150mm', label: 'Custom' },
};

function printCatalogCards(cards: CatalogCardData[], cardSize: CardSize = 'A6') {
  const printWindow = window.open('', '_blank');
  if (!printWindow) return;
  
  const size = CARD_SIZES[cardSize];
  
  const cardHtml = cards.map((card, index) => `
    <div class="catalog-card" ${index > 0 ? 'style="page-break-before: always;"' : ''}>
      <div class="card-header">
        <div class="library-title">LIBRARY CATALOG CARD</div>
      </div>
      <div class="card-body">
        <div class="field title-field">
          <span class="label">Title:</span>
          <span class="value">${card.title}</span>
        </div>
        <div class="field">
          <span class="label">Author:</span>
          <span class="value">${card.author}</span>
        </div>
        <div class="field-row">
          <div class="field">
            <span class="label">ISBN:</span>
            <span class="value mono">${card.isbn}</span>
          </div>
          <div class="field">
            <span class="label">Year:</span>
            <span class="value">${card.publishedYear || '-'}</span>
          </div>
        </div>
        <div class="field">
          <span class="label">Publisher:</span>
          <span class="value">${card.publisher || '-'}</span>
        </div>
        <div class="field">
          <span class="label">Category:</span>
          <span class="value">${card.category}</span>
        </div>
        <div class="divider"></div>
        <div class="field">
          <span class="label">SSN:</span>
          <span class="value mono">${card.ssn}</span>
        </div>
        <div class="field">
          <span class="label">Barcode:</span>
          <span class="value mono">${card.barcode}</span>
        </div>
        <div class="field">
          <span class="label">Location:</span>
          <span class="value">${card.shelfLocation || '-'}</span>
        </div>
        <div class="field">
          <span class="label">Acquired:</span>
          <span class="value">${card.acquisitionDate || '-'}</span>
        </div>
      </div>
      <div class="card-footer">
        <div class="barcode-row">
          <svg id="ssn-barcode-${index}"></svg>
        </div>
        <div class="ssn-text">${card.ssn}</div>
      </div>
    </div>
  `).join('');
  
  const barcodeScripts = cards.map((card, index) => `
    JsBarcode("#ssn-barcode-${index}", "${card.ssn}", {
      format: "CODE128",
      width: 1,
      height: 25,
      displayValue: false,
      margin: 0
    });
  `).join('\n');
  
  printWindow.document.write(`
    <html>
      <head>
        <title>Catalog Cards</title>
        <style>
          @page {
            size: ${size.width} ${size.height};
            margin: 5mm;
          }
          * { box-sizing: border-box; }
          body { 
            margin: 0;
            font-family: 'Georgia', serif;
            font-size: 9pt;
          }
          .catalog-card {
            width: calc(${size.width} - 10mm);
            height: calc(${size.height} - 10mm);
            border: 1px solid #000;
            display: flex;
            flex-direction: column;
            overflow: hidden;
          }
          .card-header {
            background: #f0f0f0;
            border-bottom: 1px solid #000;
            padding: 3mm;
            text-align: center;
          }
          .library-title {
            font-weight: bold;
            font-size: 10pt;
            letter-spacing: 1px;
          }
          .card-body {
            flex: 1;
            padding: 3mm;
          }
          .field {
            margin-bottom: 2mm;
          }
          .field-row {
            display: flex;
            gap: 3mm;
            margin-bottom: 2mm;
          }
          .field-row .field {
            flex: 1;
            margin-bottom: 0;
          }
          .label {
            font-weight: bold;
            display: inline-block;
            min-width: 18mm;
          }
          .value {
            display: inline;
          }
          .value.mono {
            font-family: 'Courier New', monospace;
            font-size: 8pt;
          }
          .title-field .value {
            font-weight: bold;
            font-size: 10pt;
          }
          .divider {
            border-top: 1px dashed #999;
            margin: 2mm 0;
          }
          .card-footer {
            border-top: 1px solid #000;
            padding: 2mm;
            text-align: center;
            background: #fafafa;
          }
          .card-footer svg {
            max-width: 100%;
            height: 20mm;
          }
          @media screen {
            body { padding: 10mm; background: #eee; }
            .catalog-card { margin-bottom: 10mm; background: white; }
          }
          @media print {
            .catalog-card { border: 1px solid #000; }
          }
        </style>
      </head>
      <body>
        ${cardHtml}
        <script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
        <script>
          ${barcodeScripts}
          setTimeout(() => window.print(), 500);
        </script>
      </body>
    </html>
  `);
  printWindow.document.close();
}

function printBarcodeSheet(ssns: string[]) {
  const printWindow = window.open('', '_blank');
  if (!printWindow) return;

  const labelsPerPage = 24;
  const pages: string[] = [];
  for (let start = 0; start < ssns.length; start += labelsPerPage) {
    const pageSsns = ssns.slice(start, start + labelsPerPage);
    const stickerDivs = pageSsns.map((ssn, pageIndex) => {
      const index = start + pageIndex;
      return `
        <div class="sticker">
          <svg id="barcode-${index}" aria-label="Barcode for ${ssn}"></svg>
          <div class="ssn">${ssn}</div>
        </div>
      `;
    }).join('');
    pages.push(`<div class="sticker-page">${stickerDivs}</div>`);
  }

  const barcodeScripts = ssns.map((ssn, index) => `
    JsBarcode("#barcode-${index}", "${ssn}", {
      format: "CODE128",
      width: 1.2,
      height: 35,
      displayValue: false,
      margin: 0
    });
  `).join('\n');
  
  printWindow.document.write(`
    <html>
      <head>
        <title>Print SSN Barcodes</title>
        <style>
          @page {
            size: A4;
            margin: 0;
          }
          * {
            box-sizing: border-box;
          }
          body {
            margin: 0;
            padding: 0;
            font-family: monospace;
          }
          .sticker-page {
            display: grid;
            grid-template-columns: repeat(3, 66.5mm);
            grid-template-rows: repeat(8, 33.9mm);
            gap: 0;
            width: 200mm;
            height: 271mm;
            margin: 5mm auto;
            break-after: page;
            page-break-after: always;
          }
          .sticker-page:last-child {
            break-after: auto;
            page-break-after: auto;
          }
          .sticker {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            text-align: center;
            padding: 2mm;
            overflow: hidden;
            min-width: 0;
            break-inside: avoid;
          }
          .sticker svg {
            max-width: 60mm;
            height: 18mm;
          }
          .ssn { 
            font-size: 7pt; 
            margin-top: 1mm;
            word-break: break-all;
            max-width: 60mm;
          }
          @media screen {
            body { padding: 5mm; background: #eee; }
            .sticker-page {
              margin: 0 auto 8mm;
              background: white;
              box-shadow: 0 1px 8px rgba(0, 0, 0, .15);
            }
            .sticker { border: 1px dashed #ccc; }
          }
          @media print {
            body { padding: 0; }
            .sticker-page {
              margin: 5mm;
              break-after: page;
              page-break-after: always;
            }
            .sticker-page:last-child {
              break-after: auto;
              page-break-after: auto;
            }
            .sticker { border: none; }
          }
        </style>
      </head>
      <body>
        ${pages.join('')}
        <script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
        <script>
          ${barcodeScripts}
          window.addEventListener('load', () => setTimeout(() => window.print(), 300));
        </script>
      </body>
    </html>
  `);
  printWindow.document.close();
}

function CopyDetailsSheet({
  open,
  onOpenChange,
  resource,
  statusFilter,
  libraryId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resource: LibraryResourceStats | null;
  statusFilter: StatusFilter;
  libraryId: number;
}) {
  const queryClient = useQueryClient();
  const [selectedCopy, setSelectedCopy] = useState<BookCopy | null>(null);
  const [selectedForPrint, setSelectedForPrint] = useState<Set<number>>(new Set());
  const [editingLocation, setEditingLocation] = useState(false);
  const [locationValue, setLocationValue] = useState("");
  const [editingUserSSN, setEditingUserSSN] = useState(false);
  const [userSSNValue, setUserSSNValue] = useState("");
  const [cardSize, setCardSize] = useState<CardSize>('A6');
  const [showCardSizeDialog, setShowCardSizeDialog] = useState(false);
  const [inlineEditCopyId, setInlineEditCopyId] = useState<number | null>(null);
  const [inlineSSNValue, setInlineSSNValue] = useState("");
  const [pendingStatusChange, setPendingStatusChange] = useState<{
    copyId: number;
    newStatus: 'DAMAGED' | 'LOST';
    bookId: number;
    libraryId: number | null;
    copyBarcode: string;
  } | null>(null);
  const [ldDescription, setLdDescription] = useState("");
  const [ldFineAmount, setLdFineAmount] = useState("");
  const [ldReplacementRequired, setLdReplacementRequired] = useState(false);
  const [ldReplacementCost, setLdReplacementCost] = useState("");
  const { format: formatCurrency } = useCurrency();

  const updateCopyMutation = useMutation({
    mutationFn: ({ id, updates }: { id: number; updates: { shelfLocation?: string | null; userDefinedSSN?: string | null; status?: 'AVAILABLE' | 'CHECKED_OUT' | 'RESERVED' | 'DAMAGED' | 'LOST' | 'IN_TRANSIT' } }) =>
      bookCopiesApi.update(id, updates),
    onSuccess: (updatedCopy) => {
      queryClient.invalidateQueries({ queryKey: ["book-copies", resource?.bookId, libraryId] });
      queryClient.invalidateQueries({ queryKey: ["library-resources", libraryId] });
      if (selectedCopy?.id === updatedCopy.id) {
        setSelectedCopy(updatedCopy);
      }
      setEditingLocation(false);
      setEditingUserSSN(false);
      setInlineEditCopyId(null);
      setInlineSSNValue("");
      toast.success("Copy updated successfully");
    },
    onError: (error: Error) => {
      toast.error(error.message);
    },
  });

  const createLostDamagedMutation = useMutation({
    mutationFn: async (payload: {
      type: 'DAMAGED' | 'LOST';
      bookId: number;
      bookCopyId: number;
      libraryId: number | null;
      description: string | null;
      fineAmount: number;
      replacementRequired: boolean;
      replacementCost: number;
    }) => {
      const resp = await fetch('/api/lost-damaged', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({ error: 'Request failed' }));
        throw new Error(err.error || 'Failed to create Lost & Damaged report');
      }
      return resp.json();
    },
    onSuccess: () => {
      toast.success('Lost & Damaged report created');
    },
    onError: (error: Error) => {
      toast.error(`Report creation failed: ${error.message}`);
    },
  });

  const { data: copies = [], isLoading: copiesLoading } = useQuery({
    queryKey: ["book-copies", resource?.bookId, libraryId],
    queryFn: () => bookCopiesApi.getByBookAndLibrary(resource!.bookId, libraryId),
    enabled: open && !!resource,
  });

  const { data: circulationHistory = [], isLoading: historyLoading } = useQuery({
    queryKey: ["circulation-history", selectedCopy?.id],
    queryFn: () => bookCopiesApi.getCirculationHistory(selectedCopy!.id),
    enabled: !!selectedCopy,
  });

  const filteredCopies = useMemo(() => {
    if (statusFilter === "all") return copies;
    return copies.filter(copy => copy.status === statusFilter);
  }, [copies, statusFilter]);

  const statusLabels: Record<StatusFilter, string> = {
    all: "All Copies",
    AVAILABLE: "Available",
    CHECKED_OUT: "Issued",
    RESERVED: "Reserved",
    DAMAGED: "Damaged",
    LOST: "Lost",
    IN_TRANSIT: "In Transit",
  };

  const handleBackToList = () => {
    setSelectedCopy(null);
  };

  const handleClose = (value: boolean) => {
    onOpenChange(value);
    if (!value) {
      setSelectedCopy(null);
      setSelectedForPrint(new Set());
      setInlineEditCopyId(null);
      setInlineSSNValue("");
    }
  };

  const togglePrintSelection = (copyId: number) => {
    setSelectedForPrint(prev => {
      const next = new Set(prev);
      if (next.has(copyId)) {
        next.delete(copyId);
      } else {
        next.add(copyId);
      }
      return next;
    });
  };

  const getDisplaySSN = (copy: BookCopy): string | null => {
    return copy.userDefinedSSN || copy.internalSSN || null;
  };

  const handleBatchPrint = () => {
    const ssnsToprint = filteredCopies
      .filter(copy => selectedForPrint.has(copy.id) && getDisplaySSN(copy))
      .map(copy => getDisplaySSN(copy) as string);
    if (ssnsToprint.length > 0) {
      printBarcodeSheet(ssnsToprint);
    }
  };

  const handlePrintCatalogCard = (copy: BookCopy) => {
    const displaySSN = getDisplaySSN(copy);
    if (!resource || !displaySSN) return;
    const cardData: CatalogCardData = {
      title: resource.title,
      author: resource.author,
      isbn: formatIsbn(resource.isbn),
      category: resource.category,
      ssn: displaySSN,
      barcode: copy.barcode,
      shelfLocation: copy.shelfLocation || undefined,
      acquisitionDate: copy.acquisitionDate ? format(new Date(copy.acquisitionDate), "MMM d, yyyy") : undefined,
    };
    printCatalogCards([cardData], cardSize);
  };

  const handleBatchPrintCatalogCards = () => {
    if (!resource) return;
    const cards: CatalogCardData[] = filteredCopies
      .filter(copy => selectedForPrint.has(copy.id) && getDisplaySSN(copy))
      .map((copy, index) => ({
        title: resource.title,
        author: resource.author,
        isbn: formatIsbn(resource.isbn),
        category: resource.category,
        ssn: getDisplaySSN(copy)!,
        barcode: copy.barcode,
        shelfLocation: copy.shelfLocation || undefined,
        acquisitionDate: copy.acquisitionDate ? format(new Date(copy.acquisitionDate), "MMM d, yyyy") : undefined,
        copyNumber: index + 1,
      }));
    if (cards.length > 0) {
      printCatalogCards(cards, cardSize);
    }
  };

  const selectAllForPrint = () => {
    const allWithSSN = filteredCopies.filter(c => getDisplaySSN(c)).map(c => c.id);
    setSelectedForPrint(new Set(allWithSSN));
  };

  const clearPrintSelection = () => {
    setSelectedForPrint(new Set());
  };

  if (!resource) return null;

  return (
    <Sheet open={open} onOpenChange={handleClose}>
      <SheetContent className="w-[95vw] sm:w-[1000px] sm:max-w-[1000px] p-0">
        <SheetHeader className="p-6 pb-4 border-b">
          {selectedCopy ? (
            <>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="icon" onClick={handleBackToList} data-testid="button-back-to-list">
                  <ArrowLeftCircle className="h-4 w-4" />
                </Button>
                <div>
                  <SheetTitle className="text-left">Circulation History</SheetTitle>
                  <SheetDescription className="text-left">
                    SSN: {getDisplaySSN(selectedCopy) || "N/A"} - {selectedCopy.barcode}
                  </SheetDescription>
                </div>
              </div>
            </>
          ) : (
            <>
              <SheetTitle className="text-left">{resource.title}</SheetTitle>
              <SheetDescription className="text-left">
                {statusLabels[statusFilter]} - {filteredCopies.length} {filteredCopies.length === 1 ? "copy" : "copies"}
              </SheetDescription>
            </>
          )}
        </SheetHeader>

        <ScrollArea className="h-[calc(100vh-120px)]">
          {selectedCopy ? (
            <div className="p-6">
              <div className="mb-4 p-4 bg-muted rounded-lg">
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <span className="text-muted-foreground">System SSN:</span>
                    <span className="ml-2 font-mono">{selectedCopy.internalSSN || "Not assigned"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Barcode:</span>
                    <span className="ml-2 font-mono">{selectedCopy.barcode}</span>
                  </div>
                  <div className="col-span-2">
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground">User Defined SSN:</span>
                      {editingUserSSN ? (
                        <div className="flex items-center gap-2 flex-1">
                          <Input
                            value={userSSNValue}
                            onChange={(e) => setUserSSNValue(e.target.value)}
                            placeholder="Enter your custom SSN identifier..."
                            className="h-8 flex-1 font-mono"
                            data-testid="input-user-ssn"
                          />
                          <Button
                            size="sm"
                            variant="default"
                            onClick={() => updateCopyMutation.mutate({ id: selectedCopy.id, updates: { userDefinedSSN: userSSNValue || null } })}
                            disabled={updateCopyMutation.isPending}
                            data-testid="button-save-user-ssn"
                          >
                            <Check className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setEditingUserSSN(false);
                              setUserSSNValue(selectedCopy.userDefinedSSN || "");
                            }}
                            data-testid="button-cancel-user-ssn"
                          >
                            <X className="h-4 w-4" />
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="font-mono">{selectedCopy.userDefinedSSN || <span className="text-muted-foreground italic">Not set</span>}</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setUserSSNValue(selectedCopy.userDefinedSSN || "");
                              setEditingUserSSN(true);
                            }}
                            data-testid="button-edit-user-ssn"
                          >
                            <Pencil className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Status:</span>
                    <Badge className="ml-2" variant={getStatusBadgeVariant(selectedCopy.status)}>
                      {selectedCopy.status.replace("_", " ")}
                    </Badge>
                  </div>
                  <div className="col-span-2">
                    <div className="flex items-center gap-2">
                      <MapPin className="h-4 w-4 text-muted-foreground" />
                      <span className="text-muted-foreground">Shelf Location:</span>
                      {editingLocation ? (
                        <div className="flex items-center gap-2 flex-1">
                          <Input
                            value={locationValue}
                            onChange={(e) => setLocationValue(e.target.value)}
                            placeholder="e.g., Shelf A-12, Floor 2 Row 5"
                            className="h-8 flex-1"
                            data-testid="input-shelf-location"
                          />
                          <Button
                            size="sm"
                            variant="default"
                            onClick={() => updateCopyMutation.mutate({ id: selectedCopy.id, updates: { shelfLocation: locationValue || null } })}
                            disabled={updateCopyMutation.isPending}
                            data-testid="button-save-location"
                          >
                            <Check className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setEditingLocation(false);
                              setLocationValue(selectedCopy.shelfLocation || "");
                            }}
                            data-testid="button-cancel-location"
                          >
                            <X className="h-4 w-4" />
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="font-medium">{selectedCopy.shelfLocation || <span className="text-muted-foreground italic">Not set</span>}</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setLocationValue(selectedCopy.shelfLocation || "");
                              setEditingLocation(true);
                            }}
                            data-testid="button-edit-location"
                          >
                            <Pencil className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* SSN Barcode Display */}
              {getDisplaySSN(selectedCopy) && (
                <div className="mb-4 p-4 border rounded-lg">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="font-semibold text-sm">SSN Barcode Label</h4>
                    <Button 
                      variant="outline" 
                      size="sm"
                      onClick={() => {
                        const displaySSN = getDisplaySSN(selectedCopy);
                        if (!displaySSN) return;
                        const printWindow = window.open('', '_blank');
                        if (printWindow) {
                          printWindow.document.write(`
                            <html>
                              <head>
                                <title>Print SSN Barcode</title>
                                <style>
                                  @page {
                                    size: A4;
                                    margin: 0;
                                  }
                                  body { 
                                    margin: 0;
                                    padding: 5mm;
                                    font-family: monospace;
                                  }
                                  .sticker-grid {
                                    display: grid;
                                    grid-template-columns: repeat(3, 66.5mm);
                                    grid-template-rows: repeat(8, 33.9mm);
                                    gap: 0;
                                    width: 200mm;
                                    height: 271mm;
                                  }
                                  .sticker {
                                    display: flex;
                                    flex-direction: column;
                                    align-items: center;
                                    justify-content: center;
                                    text-align: center;
                                    padding: 2mm;
                                    box-sizing: border-box;
                                    overflow: hidden;
                                  }
                                  .sticker svg {
                                    max-width: 60mm;
                                    height: 18mm;
                                  }
                                  .ssn { 
                                    font-size: 7pt; 
                                    margin-top: 1mm;
                                    word-break: break-all;
                                    max-width: 60mm;
                                  }
                                  @media screen {
                                    .sticker { border: 1px dashed #ccc; }
                                  }
                                  @media print {
                                    .sticker { border: none; }
                                  }
                                </style>
                              </head>
                              <body>
                                <div class="sticker-grid">
                                  <div class="sticker">
                                    <svg id="barcode"></svg>
                                    <div class="ssn">${displaySSN}</div>
                                  </div>
                                </div>
                                <script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
                                <script>
                                  JsBarcode("#barcode", "${displaySSN}", {
                                    format: "CODE128",
                                    width: 1.2,
                                    height: 35,
                                    displayValue: false,
                                    margin: 0
                                  });
                                  setTimeout(() => window.print(), 500);
                                </script>
                              </body>
                            </html>
                          `);
                          printWindow.document.close();
                        }
                      }}
                      data-testid="button-print-barcode"
                    >
                      <Printer className="h-4 w-4 mr-2" />
                      Print Label
                    </Button>
                  </div>
                  <div className="flex justify-center bg-white p-4 rounded border">
                    <Barcode 
                      value={getDisplaySSN(selectedCopy)!} 
                      format="CODE128"
                      width={1.2}
                      height={40}
                      fontSize={10}
                      margin={5}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground mt-2 text-center">
                    Sized for A4 sticker sheets (3×8 layout, 24 stickers per page)
                  </p>
                </div>
              )}

              {/* Catalog Card Section */}
              {getDisplaySSN(selectedCopy) && (
                <div className="mb-4 p-4 border rounded-lg">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="font-semibold text-sm flex items-center gap-2">
                      <CreditCard className="h-4 w-4" />
                      Catalog Card
                    </h4>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowCardSizeDialog(true)}
                        data-testid="button-card-size-settings"
                      >
                        <Settings2 className="h-4 w-4 mr-1" />
                        {CARD_SIZES[cardSize].label}
                      </Button>
                      <Button 
                        variant="outline" 
                        size="sm"
                        onClick={() => handlePrintCatalogCard(selectedCopy)}
                        data-testid="button-print-catalog-card"
                      >
                        <Printer className="h-4 w-4 mr-2" />
                        Print Card
                      </Button>
                    </div>
                  </div>
                  <div className="text-sm text-muted-foreground bg-muted/50 p-3 rounded">
                    <p>Prints a catalog card containing:</p>
                    <ul className="list-disc ml-5 mt-1 space-y-0.5">
                      <li>Book details (title, author, ISBN, publisher, year)</li>
                      <li>Copy information (SSN, barcode, location)</li>
                      <li>Acquisition date</li>
                      <li>SSN barcode for scanning</li>
                    </ul>
                  </div>
                </div>
              )}

              <h4 className="font-semibold mb-3 flex items-center gap-2">
                <History className="h-4 w-4" />
                Movement History
              </h4>
              
              {historyLoading ? (
                <div className="text-center py-8 text-muted-foreground">Loading history...</div>
              ) : circulationHistory.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground border rounded-lg border-dashed">
                  <History className="h-8 w-8 mx-auto mb-2 opacity-50" />
                  <p>No circulation history</p>
                  <p className="text-sm">This copy has not been issued yet.</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {circulationHistory.map((record) => (
                    <div key={record.id} className="p-3 border rounded-lg">
                      <div className="flex items-center justify-between mb-2">
                        <Badge variant={record.status === "ACTIVE" ? "default" : "secondary"}>
                          {record.status}
                        </Badge>
                        <span className="text-xs text-muted-foreground">
                          #{record.id}
                        </span>
                      </div>
                      <div className="grid gap-1 text-sm">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Checkout:</span>
                          <span>{format(new Date(record.checkoutDate), "MMM d, yyyy HH:mm")}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Due:</span>
                          <span>{format(new Date(record.dueDate), "MMM d, yyyy")}</span>
                        </div>
                        {record.returnDate && (
                          <div className="flex justify-between">
                            <span className="text-muted-foreground">Returned:</span>
                            <span>{format(new Date(record.returnDate), "MMM d, yyyy HH:mm")}</span>
                          </div>
                        )}
                        {record.fineAmount && record.fineAmount > 0 && (
                          <div className="flex justify-between">
                            <span className="text-muted-foreground">Fine:</span>
                            <span className="text-red-600">{formatCurrency(record.fineAmount)}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="p-6">
              {copiesLoading ? (
                <div className="text-center py-8 text-muted-foreground">Loading copies...</div>
              ) : filteredCopies.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground border rounded-lg border-dashed">
                  <Book className="h-8 w-8 mx-auto mb-2 opacity-50" />
                  <p>No copies found</p>
                  <p className="text-sm">No copies match the selected status filter.</p>
                </div>
              ) : (
                <>
                  {/* Batch Print Controls */}
                  <div className="flex flex-col gap-3 mb-4 p-4 bg-muted/50 rounded-lg">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Button 
                          variant="outline" 
                          size="sm" 
                          onClick={selectAllForPrint}
                          data-testid="button-select-all"
                        >
                          Select All
                        </Button>
                        {selectedForPrint.size > 0 && (
                          <Button 
                            variant="ghost" 
                            size="sm" 
                            onClick={clearPrintSelection}
                            data-testid="button-clear-selection"
                          >
                            Clear ({selectedForPrint.size})
                          </Button>
                        )}
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowCardSizeDialog(true)}
                        data-testid="button-card-size"
                      >
                        <Settings2 className="h-4 w-4 mr-1" />
                        Card: {CARD_SIZES[cardSize].label}
                      </Button>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button 
                        variant="outline" 
                        size="sm"
                        disabled={selectedForPrint.size === 0}
                        onClick={handleBatchPrint}
                        data-testid="button-batch-print-barcodes"
                      >
                        <Printer className="h-4 w-4 mr-2" />
                        Print Barcodes ({selectedForPrint.size})
                      </Button>
                      <Button 
                        variant="default" 
                        size="sm"
                        disabled={selectedForPrint.size === 0}
                        onClick={handleBatchPrintCatalogCards}
                        data-testid="button-batch-print-cards"
                      >
                        <CreditCard className="h-4 w-4 mr-2" />
                        Print Catalog Cards ({selectedForPrint.size})
                      </Button>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground mb-3">
                    Select copies to print barcodes (A4 sticker sheet) or catalog cards (customizable size)
                  </p>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10"></TableHead>
                        <TableHead>SSN</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Location</TableHead>
                        <TableHead></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredCopies.map((copy) => (
                        <TableRow 
                          key={copy.id} 
                          className="cursor-pointer hover:bg-muted/50"
                          onClick={() => setSelectedCopy(copy)}
                          data-testid={`row-copy-${copy.id}`}
                        >
                          <TableCell onClick={(e) => e.stopPropagation()}>
                            {(copy.userDefinedSSN || copy.internalSSN) && (
                              <input
                                type="checkbox"
                                checked={selectedForPrint.has(copy.id)}
                                onChange={() => togglePrintSelection(copy.id)}
                                className="h-4 w-4 rounded border-gray-300 cursor-pointer"
                                data-testid={`checkbox-copy-${copy.id}`}
                              />
                            )}
                          </TableCell>
                          <TableCell className="font-mono text-sm" onClick={(e) => e.stopPropagation()}>
                            {inlineEditCopyId === copy.id ? (
                              <div className="flex items-center gap-1">
                                <Input
                                  value={inlineSSNValue}
                                  onChange={(e) => setInlineSSNValue(e.target.value)}
                                  placeholder="User Defined SSN..."
                                  className="h-7 w-32 text-xs font-mono"
                                  autoFocus
                                  data-testid={`input-inline-ssn-${copy.id}`}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      updateCopyMutation.mutate({ id: copy.id, updates: { userDefinedSSN: inlineSSNValue || null } });
                                    } else if (e.key === 'Escape') {
                                      setInlineEditCopyId(null);
                                      setInlineSSNValue("");
                                    }
                                  }}
                                />
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="h-7 w-7"
                                  onClick={() => updateCopyMutation.mutate({ id: copy.id, updates: { userDefinedSSN: inlineSSNValue || null } })}
                                  disabled={updateCopyMutation.isPending}
                                  data-testid={`button-save-inline-ssn-${copy.id}`}
                                >
                                  <Check className="h-3 w-3" />
                                </Button>
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="h-7 w-7"
                                  onClick={() => {
                                    setInlineEditCopyId(null);
                                    setInlineSSNValue("");
                                  }}
                                  data-testid={`button-cancel-inline-ssn-${copy.id}`}
                                >
                                  <X className="h-3 w-3" />
                                </Button>
                              </div>
                            ) : (
                              <div className="flex items-center gap-1 group">
                                <div className="flex flex-col">
                                  {copy.userDefinedSSN ? (
                                    <>
                                      <span>{copy.userDefinedSSN}</span>
                                      {copy.internalSSN && (
                                        <span className="text-xs text-muted-foreground">Sys: {copy.internalSSN}</span>
                                      )}
                                    </>
                                  ) : copy.internalSSN ? (
                                    <span>{copy.internalSSN}</span>
                                  ) : (
                                    <span className="text-muted-foreground italic">No SSN</span>
                                  )}
                                </div>
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="h-6 w-6 opacity-0 group-hover:opacity-100 transition-opacity"
                                  onClick={() => {
                                    setInlineEditCopyId(copy.id);
                                    setInlineSSNValue(copy.userDefinedSSN || "");
                                  }}
                                  data-testid={`button-edit-inline-ssn-${copy.id}`}
                                >
                                  <Pencil className="h-3 w-3" />
                                </Button>
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            {['CHECKED_OUT', 'DAMAGED', 'LOST'].includes(copy.status) ? (
                              <div className="flex items-center gap-1">
                                <Badge variant={getStatusBadgeVariant(copy.status)}>
                                  {copy.status.replace("_", " ")}
                                </Badge>
                                {(copy.status === 'DAMAGED' || copy.status === 'LOST') && (
                                  <span className="text-xs text-muted-foreground">(Final)</span>
                                )}
                              </div>
                            ) : (
                              <Select
                                value={copy.status}
                                onValueChange={(newStatus: 'AVAILABLE' | 'RESERVED' | 'DAMAGED' | 'LOST' | 'IN_TRANSIT') => {
                                  if (newStatus !== copy.status) {
                                    if (newStatus === 'DAMAGED' || newStatus === 'LOST') {
                                      setLdDescription("");
                                      setLdFineAmount("");
                                      setLdReplacementRequired(false);
                                      setLdReplacementCost("");
                                      setPendingStatusChange({
                                        copyId: copy.id,
                                        newStatus,
                                        bookId: copy.bookId,
                                        libraryId: copy.libraryId ?? null,
                                        copyBarcode: copy.barcode,
                                      });
                                    } else {
                                      updateCopyMutation.mutate({ id: copy.id, updates: { status: newStatus } });
                                    }
                                  }
                                }}
                              >
                                <SelectTrigger className="h-7 w-[120px] text-xs" data-testid={`select-status-${copy.id}`}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="AVAILABLE">Available</SelectItem>
                                  <SelectItem value="RESERVED">Reserved</SelectItem>
                                  <SelectItem value="DAMAGED">Damaged</SelectItem>
                                  <SelectItem value="LOST">Lost</SelectItem>
                                  <SelectItem value="IN_TRANSIT">In Transit</SelectItem>
                                </SelectContent>
                              </Select>
                            )}
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {copy.shelfLocation || "-"}
                          </TableCell>
                          <TableCell>
                            <ChevronRight className="h-4 w-4 text-muted-foreground" />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </>
              )}
            </div>
          )}
        </ScrollArea>
      </SheetContent>

      {/* Card Size Settings Dialog */}
      <Dialog open={showCardSizeDialog} onOpenChange={setShowCardSizeDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Catalog Card Size</DialogTitle>
            <DialogDescription>
              Select the card size for printing catalog cards
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 py-4">
            {(Object.keys(CARD_SIZES) as CardSize[]).map((size) => (
              <Button
                key={size}
                variant={cardSize === size ? "default" : "outline"}
                className="justify-start h-auto py-3"
                onClick={() => {
                  setCardSize(size);
                  setShowCardSizeDialog(false);
                }}
                data-testid={`button-size-${size}`}
              >
                <div className="text-left">
                  <div className="font-medium">{CARD_SIZES[size].label}</div>
                  <div className="text-xs text-muted-foreground">
                    {size === 'A6' && 'Default - Standard catalog card size'}
                    {size === 'A7' && 'Smaller cards for compact spaces'}
                    {size === 'A5' && 'Larger cards with more detail space'}
                    {size === 'custom' && 'Custom size (100×150mm)'}
                  </div>
                </div>
              </Button>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCardSizeDialog(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Final Status Confirmation Dialog */}
      <Dialog open={!!pendingStatusChange} onOpenChange={(open) => !open && setPendingStatusChange(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5" />
              Mark Copy as {pendingStatusChange?.newStatus}
            </DialogTitle>
            <DialogDescription>
              Copy barcode: <span className="font-mono font-medium">{pendingStatusChange?.copyBarcode}</span>.
              {" "}<span className="text-destructive font-medium">This is a final status and cannot be changed later.</span>
              {" "}A Lost &amp; Damaged report will be filed automatically.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-1">
            <div className="space-y-1.5">
              <Label htmlFor="ld-description">Description / Notes <span className="text-muted-foreground text-xs">(optional)</span></Label>
              <Textarea
                id="ld-description"
                placeholder={pendingStatusChange?.newStatus === 'LOST' ? "How was the book lost?" : "Describe the damage…"}
                value={ldDescription}
                onChange={(e) => setLdDescription(e.target.value)}
                rows={2}
                data-testid="input-ld-description"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="ld-fine">
                  {pendingStatusChange?.newStatus === 'LOST' ? 'Replacement Fee' : 'Damage Fee'}{" "}
                  <span className="text-muted-foreground text-xs">(optional)</span>
                </Label>
                <Input
                  id="ld-fine"
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="0.00"
                  value={ldFineAmount}
                  onChange={(e) => setLdFineAmount(e.target.value)}
                  data-testid="input-ld-fine-amount"
                />
              </div>

              {pendingStatusChange?.newStatus === 'LOST' && (
                <div className="space-y-1.5">
                  <Label htmlFor="ld-replacement-cost">Replacement Cost <span className="text-muted-foreground text-xs">(optional)</span></Label>
                  <Input
                    id="ld-replacement-cost"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="0.00"
                    value={ldReplacementCost}
                    onChange={(e) => setLdReplacementCost(e.target.value)}
                    data-testid="input-ld-replacement-cost"
                  />
                </div>
              )}
            </div>

            {pendingStatusChange?.newStatus === 'LOST' && (
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="ld-replacement-required"
                  checked={ldReplacementRequired}
                  onChange={(e) => setLdReplacementRequired(e.target.checked)}
                  className="h-4 w-4 rounded border-input"
                  data-testid="checkbox-ld-replacement-required"
                />
                <Label htmlFor="ld-replacement-required" className="cursor-pointer font-normal">
                  Replacement copy required
                </Label>
              </div>
            )}
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button 
              variant="outline" 
              onClick={() => setPendingStatusChange(null)}
              data-testid="button-cancel-status-change"
            >
              Cancel
            </Button>
            <Button 
              variant="destructive"
              onClick={() => {
                if (!pendingStatusChange) return;
                const { copyId, newStatus, bookId, libraryId: copyLibraryId, copyBarcode: _barcode } = pendingStatusChange;
                const fineAmountCents = ldFineAmount ? Math.round(parseFloat(ldFineAmount) * 100) : 0;
                const replacementCostCents = ldReplacementCost ? Math.round(parseFloat(ldReplacementCost) * 100) : 0;
                updateCopyMutation.mutate(
                  { id: copyId, updates: { status: newStatus } },
                  {
                    onSuccess: () => {
                      createLostDamagedMutation.mutate({
                        type: newStatus,
                        bookId,
                        bookCopyId: copyId,
                        libraryId: copyLibraryId,
                        description: ldDescription.trim() || null,
                        fineAmount: fineAmountCents,
                        replacementRequired: ldReplacementRequired,
                        replacementCost: replacementCostCents,
                      });
                    },
                  }
                );
                setPendingStatusChange(null);
              }}
              disabled={updateCopyMutation.isPending || createLostDamagedMutation.isPending}
              data-testid="button-confirm-status-change"
            >
              Yes, Mark as {pendingStatusChange?.newStatus}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Sheet>
  );
}

export function LibraryResourcesPage() {
  const params = useParams<{ libraryId: string }>();
  const libraryId = parseInt(params.libraryId || "0");
  
  const [searchQuery, setSearchQuery] = useState("");
  const [format, setFormat] = useState("");
  const [category, setCategory] = useState("");
  const [status, setStatus] = useState("");
  const [attributeValueIds, setAttributeValueIds] = useState<number[]>([]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [resourceOffset, setResourceOffset] = useState(0);
  
  // Sheet state for copy details
  const [sheetOpen, setSheetOpen] = useState(false);
  const [selectedResource, setSelectedResource] = useState<LibraryResourceStats | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const handleStatClick = (resource: LibraryResourceStats, filter: StatusFilter) => {
    setSelectedResource(resource);
    setStatusFilter(filter);
    setSheetOpen(true);
  };

  const { data: library } = useQuery({
    queryKey: ["library", libraryId],
    queryFn: () => librariesApi.getById(libraryId),
    enabled: libraryId > 0,
  });

  const { data: resourcesData, isLoading, error } = useQuery({
    queryKey: ["library-resources", libraryId, debouncedQuery, format, category, status, attributeValueIds, resourceOffset],
    queryFn: () => librariesApi.getResources(libraryId, {
      query: debouncedQuery || undefined,
      format: format || undefined,
      category: category || undefined,
      status: status || undefined,
      attributeValueIds: attributeValueIds.length > 0 ? attributeValueIds : undefined,
      limit: LIBRARY_RESOURCES_PAGE_SIZE,
      offset: resourceOffset,
    }),
    enabled: libraryId > 0,
  });

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setResourceOffset(0);
  }, [libraryId, debouncedQuery, format, category, status, attributeValueIds]);

  const hasActiveFilters = format || category || status;

  const clearFilters = () => {
    setFormat("");
    setCategory("");
    setStatus("");
    setAttributeValueIds([]);
  };

  return (
    <MainLayout>
      <div className="flex-1 space-y-6 p-8 overflow-auto">
        <div className="flex items-center gap-4">
          <Link href={`/organizations/libraries/${libraryId}`}>
            <Button variant="ghost" size="icon" data-testid="button-back">
              <ArrowLeft className="h-5 w-5" />
            </Button>
          </Link>
          <div>
            <h1 className="text-3xl font-bold tracking-tight" data-testid="text-page-title">
              Library Resources
            </h1>
            {library && (
              <p className="text-muted-foreground">
                {library.name} - Catalog with copy statistics
              </p>
            )}
          </div>
        </div>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg flex items-center gap-2">
              <Search className="h-5 w-5" />
              Search Resources
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-4">
              <div className="flex-1 relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search by title, author, ISBN, or publisher..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-9"
                  data-testid="input-search"
                />
              </div>
              <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
                <CollapsibleTrigger asChild>
                  <Button variant="outline" data-testid="button-filters">
                    <Filter className="h-4 w-4 mr-2" />
                    Filters
                    {hasActiveFilters && (
                      <Badge variant="secondary" className="ml-2">
                        {[format, category, status].filter(Boolean).length}
                      </Badge>
                    )}
                    {filtersOpen ? (
                      <ChevronUp className="h-4 w-4 ml-2" />
                    ) : (
                      <ChevronDown className="h-4 w-4 ml-2" />
                    )}
                  </Button>
                </CollapsibleTrigger>
              </Collapsible>
            </div>

            <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
              <CollapsibleContent>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-4 border-t">
                  <div className="space-y-2">
                    <Label>Format</Label>
                    <Select value={format} onValueChange={setFormat}>
                      <SelectTrigger data-testid="select-format">
                        <SelectValue placeholder="All Formats" />
                      </SelectTrigger>
                      <SelectContent>
                        {FORMAT_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value || "all"}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <Label>Category</Label>
                    <Select value={category} onValueChange={setCategory}>
                      <SelectTrigger data-testid="select-category">
                        <SelectValue placeholder="All Categories" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Categories</SelectItem>
                        {resourcesData?.categories.map((cat) => (
                          <SelectItem key={cat} value={cat}>
                            {cat}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <Label>Copy Status</Label>
                    <Select value={status} onValueChange={setStatus}>
                      <SelectTrigger data-testid="select-status">
                        <SelectValue placeholder="All Statuses" />
                      </SelectTrigger>
                      <SelectContent>
                        {STATUS_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value || "all"}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="space-y-2 pt-4">
                  <Label>Search Attributes</Label>
                  <SearchAttributesFilter
                    selectedValueIds={attributeValueIds}
                    onChange={setAttributeValueIds}
                    align="start"
                  />
                </div>

                {(hasActiveFilters || attributeValueIds.length > 0) && (
                  <div className="flex items-center justify-end pt-4">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={clearFilters}
                      data-testid="button-clear-filters"
                    >
                      <X className="h-4 w-4 mr-2" />
                      Clear Filters
                    </Button>
                  </div>
                )}
              </CollapsibleContent>
            </Collapsible>
          </CardContent>
        </Card>

        {isLoading && (
          <div className="text-center py-12 text-muted-foreground" data-testid="loading-state">
            Loading resources...
          </div>
        )}

        {error && (
          <Card className="border-red-200 bg-red-50">
            <CardContent className="pt-6">
              <div className="text-red-600" data-testid="error-state">
                Failed to load resources. Please try again.
              </div>
            </CardContent>
          </Card>
        )}

        {resourcesData && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground" data-testid="text-result-count">
                Showing {resourcesData.total === 0 ? 0 : resourceOffset + 1}–{resourceOffset + resourcesData.resources.length} of {resourcesData.total} resources
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setResourceOffset((offset) => Math.max(0, offset - LIBRARY_RESOURCES_PAGE_SIZE))}
                  disabled={resourceOffset === 0}
                  data-testid="button-resource-previous-page"
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setResourceOffset((offset) => offset + LIBRARY_RESOURCES_PAGE_SIZE)}
                  disabled={resourceOffset + resourcesData.resources.length >= resourcesData.total}
                  data-testid="button-resource-next-page"
                >
                  Next
                </Button>
              </div>
            </div>

            {resourcesData.resources.length === 0 ? (
              <Card>
                <CardContent className="py-12 text-center text-muted-foreground">
                  <Book className="h-12 w-12 mx-auto mb-4 opacity-50" />
                  <p data-testid="empty-state">No resources found matching your criteria.</p>
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-4">
                {resourcesData.resources.map((resource) => (
                  <ResourceCard 
                    key={resource.bookId} 
                    resource={resource}
                    onStatClick={handleStatClick}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <CopyDetailsSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        resource={selectedResource}
        statusFilter={statusFilter}
        libraryId={libraryId}
      />
    </MainLayout>
  );
}

export default LibraryResourcesPage;
