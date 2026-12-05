import React, { useState, useMemo } from "react";
import { 
  DollarSign, Package, TrendingUp, Sliders, List, CircleDollarSign, 
  Plus, Edit2, Trash2, Check, RefreshCw, Smartphone, Percent, 
  ShoppingBag, CheckCircle, Clock, XCircle, ChevronRight, Save, Play, History, AlertCircle,
  ChevronDown, ChevronUp, BarChart3, ShieldCheck, Lock, Building2, Store, Truck, Send, 
  Copy, ArrowUpRight, ArrowDownRight, Zap, Flame, Award, Filter, Search, Calendar, 
  Phone, Mail, MapPin, ExternalLink, Info, CheckCheck, ArrowRight, User, Layers, Tag,
  Eye, CheckSquare, Sparkles, MessageCircle, X, Star, MessageSquarePlus, UserCheck, Ban
} from "lucide-react";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  BarChart,
  Bar,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend
} from "recharts";
import { Product, Order, OrderDispatchStatus, ResellerCalculator, BrandPartner, OrderItem, CustomerReview, UserProfile } from "../types";
import {
  CATEGORIES,
  MEN_CATEGORIES,
  WOMEN_CATEGORIES,
  ProductCollection,
  inferProductCollection,
  getProductColorImage,
  getProductBackImage,
} from "../data";
import {
  deleteProductDoc,
  getAuthHeaders,
  normalizePhone,
  saveProductDoc,
  updateProductStockDoc,
  verifyOrderPaymentAdmin,
} from "../dbClient";
import OrderHistory from "./OrderHistory";
import { generateOrderPDF } from "../utils/generateOrderPDF";

interface MerchantPortalProps {
  products: Product[];
  orders: Order[];
  calculator: ResellerCalculator;
  brandPartners: BrandPartner[];
  reviews: CustomerReview[];
  registeredUsers: UserProfile[];
  currencySymbol: string;
  brandName: string;
  merchantWhatsApp: string;
  onUpdateProducts: (products: Product[]) => void;
  onUpdateProductStock?: (productId: string, stockCount: number) => Promise<Product>;
  onSaveCatalogueProduct?: (product: Product, isNew: boolean) => Promise<Product>;
  onDeleteCatalogueProduct?: (productId: string) => Promise<void>;
  onUpdateOrders: (orders: Order[]) => void;
  onUpdateOrderDispatch?: (orderId: string, dispatchStatus: OrderDispatchStatus) => void;
  onUpdateCalculator: (calc: ResellerCalculator) => void;
  onUpdateBrandPartners: (partners: BrandPartner[]) => void;
  onUpdateBrandConfig: (brandName: string, whatsapp: string) => void;
  onSaveReview: (review: CustomerReview) => Promise<void> | void;
  onDeleteReview: (reviewId: string) => Promise<void> | void;
  theme: "dark" | "light";
}

// Combined navigation tabs
type SubTab = "catalogue" | "orders" | "reviews" | "analytics" | "calculator" | "history" | "settings";

// Common standard sizes for western & ethnic wear
const STANDARD_SIZES = ["XS", "S", "M", "L", "XL", "XXL", "3XL", "Free Size"];

// Default color palette presets
const PRESET_COLORS = [
  { name: "Pitch Black", hex: "#121212" },
  { name: "Cream White", hex: "#F5F2EB" },
  { name: "Mineral Grey", hex: "#3A3E41" },
  { name: "Vintage Sage", hex: "#7E8F7C" },
  { name: "Slate Blue", hex: "#5C6B73" },
  { name: "Terracotta Rust", hex: "#A34A38" },
  { name: "Olive Drab", hex: "#4B5320" },
  { name: "Oatmeal Melange", hex: "#D6CFC7" },
];

export default function MerchantPortal({
  products,
  orders,
  calculator,
  brandPartners,
  reviews,
  registeredUsers,
  currencySymbol,
  brandName,
  merchantWhatsApp,
  onUpdateProducts,
  onUpdateProductStock,
  onSaveCatalogueProduct,
  onDeleteCatalogueProduct,
  onUpdateOrders,
  onUpdateOrderDispatch,
  onUpdateCalculator,
  onUpdateBrandPartners,
  onUpdateBrandConfig,
  onSaveReview,
  onDeleteReview,
  theme,
}: MerchantPortalProps) {
  // Default to the combined Brand & Product Catalogue page
  const [activeTab, setActiveTab] = useState<SubTab>("catalogue");
  const isDark = theme === "dark";

  // Server-side Integration Status (WhatsApp / SMS / Email / Bill Mailer via Secrets)
  const [integrationStatus, setIntegrationStatus] = useState<{
    email: { configured: boolean; provider: string };
    whatsapp: { configured: boolean; provider: string };
    sms: { configured: boolean; provider: string };
  } | null>(null);
  const [dispatchingOrderId, setDispatchingOrderId] = useState<string | null>(null);
  const [verifyingOrderId, setVerifyingOrderId] = useState<string | null>(null);
  const [orderActionError, setOrderActionError] = useState<string | null>(null);

  React.useEffect(() => {
    fetch("/api/integrations/status", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) setIntegrationStatus(data);
      })
      .catch(() => {});
  }, [activeTab]);

  const handleVerifyOrderPayment = async (order: Order) => {
    setVerifyingOrderId(order.id);
    setOrderActionError(null);
    try {
      const updatedOrder = await verifyOrderPaymentAdmin(order.id, order.transactionId);
      onUpdateOrders(orders.map((item) => (item.id === order.id ? updatedOrder : item)));
    } catch (err: any) {
      setOrderActionError(err?.message || `Failed to verify payment for order ${order.id}.`);
    } finally {
      setVerifyingOrderId(null);
    }
  };

  const handleMerchantDispatchOrder = async (
    order: Order,
    recoverUncertain = false
  ) => {
    setDispatchingOrderId(order.id);
    setOrderActionError(null);
    try {
      const pdfArtifact = generateOrderPDF(order, { currencySymbol, brandName });
      const resp = await fetch("/api/notifications/order-dispatch", {
        method: "POST",
        credentials: "include",
        headers: {
          ...getAuthHeaders("admin"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          orderId: order.id,
          clientPdfBase64: pdfArtifact.base64,
          clientPdfFilename: pdfArtifact.filename,
          forceResend: true,
          adminResend: true,
          recoverUncertain,
        }),
      });
      if (resp.ok) {
        const result: OrderDispatchStatus = await resp.json();
        if (onUpdateOrderDispatch) {
          onUpdateOrderDispatch(order.id, result);
        } else {
          onUpdateOrders(orders.map((item) => (item.id === order.id ? { ...item, dispatchStatus: result } : item)));
        }
      } else {
        const errData = await resp.json().catch(() => ({}));
        setOrderActionError(
          errData?.error || `Failed to dispatch notifications for order ${order.id}.`
        );
      }
    } catch (err: any) {
      console.error("Failed to trigger order confirmations from Merchant Hub:", err);
      setOrderActionError(
        err?.message || `Failed to dispatch notifications for order ${order.id}.`
      );
    } finally {
      setDispatchingOrderId(null);
    }
  };

  // Manual Customer Review Form State
  const [editingReviewId, setEditingReviewId] = useState<string | null>(null);
  const [reviewProfileLookup, setReviewProfileLookup] = useState("");
  const [reviewName, setReviewName] = useState("");
  const [reviewEmail, setReviewEmail] = useState("");
  const [reviewPhone, setReviewPhone] = useState("");
  const [reviewRoleOrCompany, setReviewRoleOrCompany] = useState("");
  const [reviewProductId, setReviewProductId] = useState("");
  const [reviewRating, setReviewRating] = useState<number>(5);
  const [reviewHighlight, setReviewHighlight] = useState("");
  const [reviewContent, setReviewContent] = useState("");
  const [isSavingReview, setIsSavingReview] = useState(false);

  const matchedCustomerProfile = useMemo(() => {
    const queryStr = reviewProfileLookup.trim().toLowerCase();
    const emailStr = reviewEmail.trim().toLowerCase();
    const phoneDigits = normalizePhone(reviewPhone || reviewProfileLookup);
    const nameStr = reviewName.trim().toLowerCase();

    return (
      registeredUsers.find((u) => {
        if (queryStr) {
          const uEmail = (u.email || "").trim().toLowerCase();
          const uName = (u.name || "").trim().toLowerCase();
          const uPhoneDigits = normalizePhone(u.phone || "");
          if (
            u.id.toLowerCase() === queryStr ||
            (uEmail && uEmail === queryStr) ||
            (uName && uName === queryStr) ||
            (phoneDigits.length >= 7 && uPhoneDigits.endsWith(phoneDigits.slice(-10)))
          ) {
            return true;
          }
        }
        if (emailStr && u.email && u.email.trim().toLowerCase() === emailStr) {
          return true;
        }
        if (phoneDigits.length >= 7 && u.phone && normalizePhone(u.phone).endsWith(phoneDigits.slice(-10))) {
          return true;
        }
        if (nameStr && u.name && u.name.trim().toLowerCase() === nameStr) {
          return true;
        }
        return false;
      }) || null
    );
  }, [registeredUsers, reviewProfileLookup, reviewEmail, reviewPhone, reviewName]);

  const handleSelectProfileForReview = (user: UserProfile) => {
    setReviewProfileLookup(user.email || user.phone || user.name);
    setReviewName(user.name);
    setReviewEmail(user.email || "");
    setReviewPhone(user.phone || "");
  };

  const resetReviewForm = () => {
    setEditingReviewId(null);
    setReviewProfileLookup("");
    setReviewName("");
    setReviewEmail("");
    setReviewPhone("");
    setReviewRoleOrCompany("");
    setReviewProductId("");
    setReviewRating(5);
    setReviewHighlight("");
    setReviewContent("");
  };

  const handlePublishReview = async (e: React.FormEvent) => {
    e.preventDefault();
    const resolvedName = (matchedCustomerProfile?.name || reviewName).trim();
    if (!resolvedName || !reviewHighlight.trim() || !reviewContent.trim()) {
      alert("Please provide the reviewer name, headline, and review content.");
      return;
    }

    const selectedProd = products.find((p) => p.id === reviewProductId);
    const existingReview = editingReviewId
      ? reviews.find((r) => r.id === editingReviewId)
      : undefined;

    const newReview: CustomerReview = {
      id: editingReviewId || `rev_${Date.now()}`,
      reviewerName: resolvedName,
      ...(matchedCustomerProfile?.email || reviewEmail.trim()
        ? { reviewerEmail: (matchedCustomerProfile?.email || reviewEmail).trim() }
        : {}),
      ...(matchedCustomerProfile?.phone || reviewPhone.trim()
        ? { reviewerPhone: (matchedCustomerProfile?.phone || reviewPhone).trim() }
        : {}),
      ...(matchedCustomerProfile
        ? {
            matchedUserId: matchedCustomerProfile.id,
            ...(matchedCustomerProfile.avatarUrl
              ? { reviewerAvatar: matchedCustomerProfile.avatarUrl }
              : {}),
          }
        : {}),
      ...(reviewRoleOrCompany.trim() ? { roleOrCompany: reviewRoleOrCompany.trim() } : {}),
      ...(selectedProd
        ? { productId: selectedProd.id, productName: selectedProd.name }
        : {}),
      rating: reviewRating,
      highlight: reviewHighlight.trim(),
      content: reviewContent.trim(),
      createdAt: existingReview?.createdAt || new Date().toISOString(),
    };

    setIsSavingReview(true);
    try {
      await onSaveReview(newReview);
      resetReviewForm();
    } finally {
      setIsSavingReview(false);
    }
  };

  // Catalogue sub-views: "articles" (Unified Catalogue Matrix) or "brands" (Grouped by Partner Shop)
  const [catalogueView, setCatalogueView] = useState<"articles" | "shops">("articles");
  const [catalogueSearch, setCatalogueSearch] = useState("");
  const [catalogueCollectionFilter, setCatalogueCollectionFilter] = useState<"all" | ProductCollection>("all");
  const [catalogueCategoryFilter, setCatalogueCategoryFilter] = useState("All");
  const [catalogueBrandFilter, setCatalogueBrandFilter] = useState("All");

  // Dynamic color & Front/Back view selection per catalogue card
  const [cardSelectedColors, setCardSelectedColors] = useState<Record<string, string>>({});
  const [cardViewSides, setCardViewSides] = useState<Record<string, "front" | "back">>({});

  // Date Filter for Revenue Analytics (7D, 14D, 30D, all)
  const [analyticsDateRange, setAnalyticsDateRange] = useState<"7d" | "14d" | "30d" | "all">("14d");

  // Local state for calculator & brand settings
  const [localCalc, setLocalCalc] = useState<ResellerCalculator>({ ...calculator });
  const [editingBrand, setEditingBrand] = useState(brandName);
  const [editingWhatsApp, setEditingWhatsApp] = useState(merchantWhatsApp);

  // Orders Search & Status Filter
  const [ordersSearch, setOrdersSearch] = useState("");
  const [ordersStatusFilter, setOrdersStatusFilter] = useState<string>("all");

  // Sourcing WhatsApp / PO Modal State
  const [isSourcingModalOpen, setIsSourcingModalOpen] = useState(false);
  const [sourcingTargetProduct, setSourcingTargetProduct] = useState<Product | null>(null);
  const [sourcingTargetBrand, setSourcingTargetBrand] = useState<BrandPartner | null>(null);
  const [sourcingSelectedSize, setSourcingSelectedSize] = useState("L");
  const [sourcingSelectedColor, setSourcingSelectedColor] = useState("");
  const [sourcingQuantity, setSourcingQuantity] = useState(1);
  const [sourcingCustomerNote, setSourcingCustomerNote] = useState("");
  const [copiedSourcingText, setCopiedSourcingText] = useState(false);

  // Unified "Add / Edit Article Catalogue" Modal State
  const [isCatalogueModalOpen, setIsCatalogueModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);

  // Form Fields for Article Catalogue & Brand details
  const [formIsNewBrand, setFormIsNewBrand] = useState(false);
  const [formSelectedBrandId, setFormSelectedBrandId] = useState(brandPartners[0]?.id || "");
  const [formBrandName, setFormBrandName] = useState("");
  const [formBrandShopName, setFormBrandShopName] = useState("");
  const [formBrandContact, setFormBrandContact] = useState("");
  const [formBrandPhone, setFormBrandPhone] = useState("+91 ");
  const [formBrandWhatsapp, setFormBrandWhatsapp] = useState("+91 ");
  const [formBrandEmail, setFormBrandEmail] = useState("");
  const [formBrandLocation, setFormBrandLocation] = useState("");
  const [formBrandLeadTime, setFormBrandLeadTime] = useState(2);

  // Article Specifications
  const [formArtName, setFormArtName] = useState("");
  const [formArtCollection, setFormArtCollection] = useState<ProductCollection>("men");
  const [formArtCategory, setFormArtCategory] = useState(MEN_CATEGORIES[0]);
  const [formArtSku, setFormArtSku] = useState("");
  const [formArtDesc, setFormArtDesc] = useState("");
  const [formArtImage, setFormArtImage] = useState("https://images.unsplash.com/photo-1521572267360-ee0c2909d518?q=80&w=800");
  const [formArtBackImage, setFormArtBackImage] = useState("");
  const [formArtBasePrice, setFormArtBasePrice] = useState(650); // Wholesale cost from brand
  const [formArtPrice, setFormArtPrice] = useState(1590); // Retail price for customer
  const [formArtStockCount, setFormArtStockCount] = useState<string>("25");
  const [formIsFeatured, setFormIsFeatured] = useState<boolean>(false); // Storefront Hero Slideshow toggle
  const [catalogueFormError, setCatalogueFormError] = useState<string | null>(null);
  const [isSavingCatalogue, setIsSavingCatalogue] = useState<boolean>(false);

  // Per-Product Inventory Management State (PostgreSQL-confirmed updates only)
  const [stockDrafts, setStockDrafts] = useState<Record<string, string>>({});
  const [savingStockIds, setSavingStockIds] = useState<Record<string, boolean>>({});
  const [stockCardErrors, setStockCardErrors] = useState<Record<string, string>>({});
  const [deletingConfirmId, setDeletingConfirmId] = useState<string | null>(null);
  const [deletingProductId, setDeletingProductId] = useState<string | null>(null);
  const [inventoryNotice, setInventoryNotice] = useState<{
    type: "success" | "error";
    title: string;
    message: string;
  } | null>(null);

  React.useEffect(() => {
    setStockDrafts((prev) => {
      const next: Record<string, string> = {};
      for (const p of products) {
        if (savingStockIds[p.id] && prev[p.id] !== undefined) {
          next[p.id] = prev[p.id];
        } else {
          next[p.id] = String(p.stockCount);
        }
      }
      return next;
    });
  }, [products]);

  React.useEffect(() => {
    if (!inventoryNotice) return;
    const timer = window.setTimeout(() => setInventoryNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [inventoryNotice]);

  const validateStockInput = (
    raw: string
  ): { ok: true; value: number } | { ok: false; error: string } => {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) {
      return { ok: false, error: "Enter a whole-number stock quantity (0 or greater)." };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        error: "Negative or decimal stock quantities are not allowed.",
      };
    }
    return { ok: true, value: parsed };
  };

  const commitProductStockToPostgres = async (
    product: Product,
    nextStockCount: number,
    actionLabel: "save" | "out_of_stock" | "restock"
  ) => {
    if (!Number.isInteger(nextStockCount) || nextStockCount < 0) {
      setStockCardErrors((prev) => ({
        ...prev,
        [product.id]: "Negative stock quantities are not allowed.",
      }));
      return;
    }

    setStockCardErrors((prev) => {
      const copy = { ...prev };
      delete copy[product.id];
      return copy;
    });
    setSavingStockIds((prev) => ({ ...prev, [product.id]: true }));

    try {
      const updatedProduct = onUpdateProductStock
        ? await onUpdateProductStock(product.id, nextStockCount)
        : await updateProductStockDoc(product.id, nextStockCount);

      if (!onUpdateProductStock) {
        onUpdateProducts(
          products.map((item) => (item.id === product.id ? updatedProduct : item))
        );
      }

      setStockDrafts((prev) => ({
        ...prev,
        [product.id]: String(updatedProduct.stockCount),
      }));

      const isNowAvailable = updatedProduct.isAvailable && updatedProduct.stockCount > 0;
      const title =
        actionLabel === "out_of_stock"
          ? "Marked Out of Stock"
          : actionLabel === "restock"
          ? "Article Restocked"
          : "Stock Updated";
      const message =
        updatedProduct.stockCount === 0 || !isNowAvailable
          ? `"${updatedProduct.name}" is now Out of Stock (0 units) in PostgreSQL.`
          : `"${updatedProduct.name}" stock saved at ${updatedProduct.stockCount} unit${updatedProduct.stockCount === 1 ? "" : "s"} (Available) in PostgreSQL.`;

      setInventoryNotice({
        type: "success",
        title,
        message,
      });
    } catch (err: any) {
      setStockDrafts((prev) => ({
        ...prev,
        [product.id]: String(product.stockCount),
      }));
      const errMsg = err?.message || "Failed to persist stock update to PostgreSQL.";
      setStockCardErrors((prev) => ({ ...prev, [product.id]: errMsg }));
      setInventoryNotice({
        type: "error",
        title: "Stock Update Failed",
        message: errMsg,
      });
    } finally {
      setSavingStockIds((prev) => {
        const copy = { ...prev };
        delete copy[product.id];
        return copy;
      });
    }
  };

  // Toggle article featured status in Storefront Hero Slideshow
  const handleToggleFeaturedArticle = async (productId: string) => {
    const target = products.find((p) => p.id === productId);
    if (!target) return;
    const toggledProduct: Product = { ...target, isFeatured: !target.isFeatured };
    try {
      const saved = onSaveCatalogueProduct
        ? await onSaveCatalogueProduct(toggledProduct, false)
        : await saveProductDoc(toggledProduct);
      if (!onSaveCatalogueProduct) {
        onUpdateProducts(products.map((p) => (p.id === productId ? saved : p)));
      }
      setInventoryNotice({
        type: "success",
        title: saved.isFeatured ? "Added to Hero Slideshow" : "Removed from Hero Slideshow",
        message: `"${saved.name}" updated in PostgreSQL.`,
      });
    } catch (err: any) {
      setInventoryNotice({
        type: "error",
        title: "Hero Update Failed",
        message: err?.message || "Could not update hero slideshow status.",
      });
    }
  };

  // Sizes Available in Form (Multi-Select)
  const [formSelectedSizes, setFormSelectedSizes] = useState<string[]>(["S", "M", "L", "XL", "XXL"]);
  const [customSizeInput, setCustomSizeInput] = useState("");

  // Colors Available in Form (preserve per-color image/backImage if configured)
  const [formColors, setFormColors] = useState<Product["colors"]>([
    { name: "Pitch Black", hex: "#121212" },
    { name: "Cream White", hex: "#F5F2EB" }
  ]);
  const [newColorName, setNewColorName] = useState("");
  const [newColorHex, setNewColorHex] = useState("#3A3E41");

  // Helper to open the Sourcing Modal for an article
  const handleOpenSourcingModal = (product: Product, orderDetails?: { size: string; color: string; qty: number; customerName: string; orderId: string }) => {
    setSourcingTargetProduct(product);
    const matchedBrand = brandPartners.find((b) => b.id === product.brandId) || {
      id: product.brandId || "brand_partner",
      name: product.brandName || "Collaborating Brand Partner",
      shopName: product.brandShopName || product.brandName || "Shop Partner",
      contactPerson: product.brandContactPerson || "Shop Owner / Sourcing Contact",
      phone: product.brandPhone || "+91 98765 43210",
      whatsapp: product.brandWhatsapp || product.brandPhone || "+91 98765 43210",
      email: product.brandEmail || "orders@brandpartner.in",
      location: product.brandLocation || "Tirupur / Mumbai",
      leadTimeDays: 2,
      minimumOrderQty: 1,
    };
    setSourcingTargetBrand(matchedBrand);

    if (orderDetails) {
      setSourcingSelectedSize(orderDetails.size);
      setSourcingSelectedColor(orderDetails.color);
      setSourcingQuantity(orderDetails.qty);
      setSourcingCustomerNote(`Customer: ${orderDetails.customerName} (Order #${orderDetails.orderId})`);
    } else {
      setSourcingSelectedSize(product.sizes[0] || "L");
      setSourcingSelectedColor(product.colors[0]?.name || "Pitch Black");
      setSourcingQuantity(1);
      setSourcingCustomerNote("Customer Sourcing Requirement");
    }

    setCopiedSourcingText(false);
    setIsSourcingModalOpen(true);
  };

  // Helper to generate the exact WhatsApp on-demand sourcing text
  const generateSourcingWhatsAppText = (): string => {
    if (!sourcingTargetProduct || !sourcingTargetBrand) return "";
    const estDeliveryDate = new Date();
    estDeliveryDate.setDate(estDeliveryDate.getDate() + (sourcingTargetBrand.leadTimeDays || 2));

    return `*ON-DEMAND SOURCING ORDER — ${brandName.toUpperCase()}*
Hello ${sourcingTargetBrand.contactPerson} (${sourcingTargetBrand.name}),
A customer has just placed an order for your article on our storefront.

*Article Details to Source:*
• Article: *${sourcingTargetProduct.name}*
• SKU: ${sourcingTargetProduct.sku || "N/A"}
• Category: ${sourcingTargetProduct.category}
• Required Size: *${sourcingSelectedSize}*
• Required Color: *${sourcingSelectedColor}*
• Quantity: *${sourcingQuantity} piece(s)*
• Agreed Sourcing Cost: ${currencySymbol}${sourcingTargetProduct.basePrice} / unit
• Total Payable to ${sourcingTargetBrand.name}: *${currencySymbol}${(sourcingTargetProduct.basePrice * sourcingQuantity).toLocaleString()}*

*Fulfillment Request:*
• Order Reference: ${sourcingCustomerNote || "Direct Storefront Customer Order"}
• Target Handover Date: ${estDeliveryDate.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}
• Hub Delivery: Please prepare this unit for our courier pickup / direct customer dispatch.

Please confirm that you have this size and color ready for handover. Thank you!`;
  };

  const handleSendSourcingWhatsApp = () => {
    if (!sourcingTargetBrand) return;
    const text = generateSourcingWhatsAppText();
    const cleanPhone = sourcingTargetBrand.whatsapp.replace(/[^0-9]/g, "");
    const url = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(text)}`;
    window.open(url, "_blank");
    setIsSourcingModalOpen(false);
  };

  const handleCopySourcingText = () => {
    const text = generateSourcingWhatsAppText();
    navigator.clipboard.writeText(text);
    setCopiedSourcingText(true);
    setTimeout(() => setCopiedSourcingText(false), 2500);
  };

  // Open "Add Article Catalogue" Modal
  const handleOpenAddCatalogue = (productToEdit?: Product) => {
    if (productToEdit) {
      setEditingProduct(productToEdit);
      setFormIsNewBrand(false);
      setFormSelectedBrandId(productToEdit.brandId || brandPartners[0]?.id || "");
      
      const matchedBrand = brandPartners.find((b) => b.id === productToEdit.brandId);
      setFormBrandName(productToEdit.brandName || matchedBrand?.name || "");
      setFormBrandShopName(productToEdit.brandShopName || matchedBrand?.shopName || "");
      setFormBrandContact(productToEdit.brandContactPerson || matchedBrand?.contactPerson || "");
      setFormBrandPhone(productToEdit.brandPhone || matchedBrand?.phone || "+91 ");
      setFormBrandWhatsapp(productToEdit.brandWhatsapp || matchedBrand?.whatsapp || "+91 ");
      setFormBrandEmail(productToEdit.brandEmail || matchedBrand?.email || "");
      setFormBrandLocation(productToEdit.brandLocation || matchedBrand?.location || "");
      setFormBrandLeadTime(matchedBrand?.leadTimeDays || 2);

      setFormArtName(productToEdit.name);
      const inferredCol = inferProductCollection(productToEdit);
      setFormArtCollection(inferredCol);
      setFormArtCategory(productToEdit.category);
      setFormArtSku(productToEdit.sku || "");
      setFormArtDesc(productToEdit.description);
      setFormArtImage(productToEdit.images[0] || "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?q=80&w=800");
      setFormArtBackImage(productToEdit.backImage || getProductBackImage(productToEdit) || "");
      setFormArtBasePrice(productToEdit.basePrice);
      setFormArtPrice(productToEdit.price);
      setFormArtStockCount(String(productToEdit.stockCount));
      setFormSelectedSizes(productToEdit.sizes || ["S", "M", "L", "XL", "XXL"]);
      setFormColors(productToEdit.colors || [{ name: "Pitch Black", hex: "#121212" }]);
      setFormIsFeatured(productToEdit.isFeatured ?? false);
      setCatalogueFormError(null);
    } else {
      setEditingProduct(null);
      setFormIsNewBrand(false);
      const defaultBrand = brandPartners[0];
      setFormSelectedBrandId(defaultBrand?.id || "");
      setFormBrandName(defaultBrand?.name || "");
      setFormBrandShopName(defaultBrand?.shopName || "");
      setFormBrandContact(defaultBrand?.contactPerson || "");
      setFormBrandPhone(defaultBrand?.phone || "+91 ");
      setFormBrandWhatsapp(defaultBrand?.whatsapp || "+91 ");
      setFormBrandEmail(defaultBrand?.email || "");
      setFormBrandLocation(defaultBrand?.location || "");
      setFormBrandLeadTime(defaultBrand?.leadTimeDays || 2);

      setFormArtName("");
      setFormArtCollection("men");
      setFormArtCategory(MEN_CATEGORIES[0]);
      setFormArtSku(`SKU-${Math.floor(1000 + Math.random() * 9000)}`);
      setFormArtDesc("");
      setFormArtImage("https://images.unsplash.com/photo-1521572267360-ee0c2909d518?q=80&w=800");
      setFormArtBackImage("");
      setFormArtBasePrice(650);
      setFormArtPrice(1590);
      setFormArtStockCount("25");
      setFormSelectedSizes(["S", "M", "L", "XL", "XXL"]);
      setFormColors([
        { name: "Pitch Black", hex: "#121212" },
        { name: "Cream White", hex: "#F5F2EB" }
      ]);
      setFormIsFeatured(false);
      setCatalogueFormError(null);
    }
    setIsCatalogueModalOpen(true);
  };

  // Toggle size selection in form
  const handleToggleSize = (size: string) => {
    if (formSelectedSizes.includes(size)) {
      if (formSelectedSizes.length === 1) {
        alert("At least one size must remain selected for customer ordering.");
        return;
      }
      setFormSelectedSizes(formSelectedSizes.filter((s) => s !== size));
    } else {
      setFormSelectedSizes([...formSelectedSizes, size]);
    }
  };

  // Add custom size
  const handleAddCustomSize = () => {
    const trimmed = customSizeInput.trim().toUpperCase();
    if (trimmed && !formSelectedSizes.includes(trimmed)) {
      setFormSelectedSizes([...formSelectedSizes, trimmed]);
      setCustomSizeInput("");
    }
  };

  // Add color to article
  const handleAddColor = () => {
    const trimmed = newColorName.trim();
    if (!trimmed) {
      alert("Please enter a color label (e.g., 'Pitch Black', 'Mineral Grey').");
      return;
    }
    if (formColors.some((c) => c.name.toLowerCase() === trimmed.toLowerCase())) {
      alert("This color label is already added.");
      return;
    }
    setFormColors([...formColors, { name: trimmed, hex: newColorHex }]);
    setNewColorName("");
  };

  // Remove color
  const handleRemoveColor = (colorName: string) => {
    if (formColors.length === 1) {
      alert("At least one color must be available.");
      return;
    }
    setFormColors(formColors.filter((c) => c.name !== colorName));
  };

  // Save Article Catalogue Entry (persists to PostgreSQL before notifying/closing)
  const handleSaveCatalogueProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingCatalogue) return;
    setCatalogueFormError(null);

    if (!formArtName.trim() || !formArtDesc.trim()) {
      setCatalogueFormError("Please enter the article title and fabric/sizing description.");
      return;
    }
    if (formSelectedSizes.length === 0) {
      setCatalogueFormError("Please select at least one available size.");
      return;
    }
    if (formColors.length === 0) {
      setCatalogueFormError("Please configure at least one available color.");
      return;
    }

    let createdStockCount = 0;
    if (!editingProduct) {
      const stockCheck = validateStockInput(formArtStockCount);
      if (!stockCheck.ok) {
        setCatalogueFormError((stockCheck as { ok: false; error: string }).error);
        return;
      }
      createdStockCount = stockCheck.value;
    }

    let finalBrandId = formSelectedBrandId;
    let finalBrandName = formBrandName;
    let finalShopName = formBrandShopName;
    let finalContact = formBrandContact;
    let finalPhone = formBrandPhone;
    let finalWhatsapp = formBrandWhatsapp;
    let finalEmail = formBrandEmail;
    let finalLocation = formBrandLocation;

    // If adding a new brand partner, register it in brandPartners
    if (formIsNewBrand) {
      if (!formBrandName.trim() || !formBrandContact.trim()) {
        setCatalogueFormError("Please provide the Shop/Brand name and a contact person.");
        return;
      }
      finalBrandId = `brand_${Date.now()}`;
      finalBrandName = formBrandName.trim();
      finalShopName = formBrandShopName.trim() || formBrandName.trim();
      finalContact = formBrandContact.trim();
      finalPhone = formBrandPhone.trim();
      finalWhatsapp = formBrandWhatsapp.trim() || formBrandPhone.trim();
      finalEmail = formBrandEmail.trim();
      finalLocation = formBrandLocation.trim();

      const newBrand: BrandPartner = {
        id: finalBrandId,
        name: finalBrandName,
        shopName: finalShopName,
        contactPerson: finalContact,
        phone: finalPhone,
        whatsapp: finalWhatsapp,
        email: finalEmail,
        location: finalLocation,
        leadTimeDays: Number(formBrandLeadTime) || 2,
        minimumOrderQty: 1,
        marginSplitPercent:
          formArtPrice > 0
            ? Math.round(((formArtPrice - formArtBasePrice) / formArtPrice) * 100)
            : 0,
      };
      onUpdateBrandPartners([...brandPartners, newBrand]);
    } else {
      const existing = brandPartners.find((b) => b.id === formSelectedBrandId);
      if (existing) {
        finalBrandName = existing.name;
        finalShopName = existing.shopName || existing.name;
        finalContact = existing.contactPerson;
        finalPhone = existing.phone;
        finalWhatsapp = existing.whatsapp;
        finalEmail = existing.email;
        finalLocation = existing.location;
      }
    }

    const resolvedFrontImage =
      formArtImage.trim() ||
      editingProduct?.images?.[0] ||
      "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?q=80&w=800";
    const resolvedBackImage = formArtBackImage.trim();

    let targetProduct: Product;
    if (editingProduct) {
      const liveExisting = products.find((p) => p.id === editingProduct.id) || editingProduct;
      const extraImages = (liveExisting.images || []).filter(
        (img) =>
          img &&
          img !== liveExisting.images?.[0] &&
          img !== liveExisting.backImage &&
          img !== resolvedFrontImage &&
          img !== resolvedBackImage
      );
      const nextImages =
        resolvedBackImage && resolvedBackImage !== resolvedFrontImage
          ? [resolvedFrontImage, resolvedBackImage, ...extraImages]
          : [resolvedFrontImage, ...extraImages];

      const { backImage: _prevBack, ...baseRest } = liveExisting;
      targetProduct = {
        ...baseRest,
        name: formArtName.trim(),
        collection: formArtCollection,
        category: formArtCategory,
        sku: formArtSku.trim() || liveExisting.sku,
        description: formArtDesc.trim(),
        basePrice: Number(formArtBasePrice),
        price: Number(formArtPrice),
        sizes: formSelectedSizes,
        colors: formColors.map((col, idx) =>
          idx === 0
            ? {
                ...col,
                image: resolvedFrontImage,
                ...(resolvedBackImage ? { backImage: resolvedBackImage } : {}),
              }
            : col
        ),
        images: nextImages,
        ...(resolvedBackImage ? { backImage: resolvedBackImage } : {}),
        // Preserve live inventory & availability during ordinary product detail edits
        isAvailable: liveExisting.stockCount > 0 ? liveExisting.isAvailable : false,
        stockCount: liveExisting.stockCount,
        brandId: finalBrandId,
        brandName: finalBrandName,
        brandShopName: finalShopName,
        brandContactPerson: finalContact,
        brandPhone: finalPhone,
        brandWhatsapp: finalWhatsapp,
        brandLocation: finalLocation,
        brandEmail: finalEmail,
        sourcingLeadTime: `${formBrandLeadTime} days on-demand`,
        isFeatured: formIsFeatured,
      };
    } else {
      const nextImages =
        resolvedBackImage && resolvedBackImage !== resolvedFrontImage
          ? [resolvedFrontImage, resolvedBackImage]
          : [resolvedFrontImage];

      targetProduct = {
        id: `prod_${Date.now()}`,
        name: formArtName.trim(),
        collection: formArtCollection,
        category: formArtCategory,
        sku: formArtSku.trim() || `SKU-${Date.now().toString().slice(-4)}`,
        description: formArtDesc.trim(),
        basePrice: Number(formArtBasePrice),
        price: Number(formArtPrice),
        sizes: formSelectedSizes,
        colors: formColors.map((col, idx) =>
          idx === 0
            ? {
                ...col,
                image: resolvedFrontImage,
                ...(resolvedBackImage ? { backImage: resolvedBackImage } : {}),
              }
            : col
        ),
        images: nextImages,
        ...(resolvedBackImage ? { backImage: resolvedBackImage } : {}),
        isAvailable: createdStockCount > 0,
        stockCount: createdStockCount,
        initialStock: createdStockCount,
        brandId: finalBrandId,
        brandName: finalBrandName,
        brandShopName: finalShopName,
        brandContactPerson: finalContact,
        brandPhone: finalPhone,
        brandWhatsapp: finalWhatsapp,
        brandLocation: finalLocation,
        brandEmail: finalEmail,
        sourcingLeadTime: `${formBrandLeadTime} days on-demand`,
        isFeatured: formIsFeatured,
      };
    }

    try {
      setIsSavingCatalogue(true);
      const saved = onSaveCatalogueProduct
        ? await onSaveCatalogueProduct(targetProduct, !editingProduct)
        : await saveProductDoc(targetProduct);

      if (!onSaveCatalogueProduct) {
        onUpdateProducts(
          editingProduct
            ? products.map((p) => (p.id === saved.id ? saved : p))
            : [saved, ...products]
        );
      }

      setInventoryNotice({
        type: "success",
        title: editingProduct ? "Article Details Updated" : "Article Created",
        message: `"${saved.name}" (${saved.stockCount} in stock • ${
          saved.isAvailable && saved.stockCount > 0 ? "Available" : "Out of Stock"
        }) saved to PostgreSQL.`,
      });
      setIsCatalogueModalOpen(false);
    } catch (err: any) {
      setCatalogueFormError(
        err?.message || "Failed to save article details to PostgreSQL. Please retry."
      );
    } finally {
      setIsSavingCatalogue(false);
    }
  };

  const handleDeleteProduct = async (product: Product) => {
    if (deletingProductId) return;
    try {
      setDeletingProductId(product.id);
      if (onDeleteCatalogueProduct) {
        await onDeleteCatalogueProduct(product.id);
      } else {
        await deleteProductDoc(product.id);
        onUpdateProducts(products.filter((p) => p.id !== product.id));
      }
      setDeletingConfirmId(null);
      setInventoryNotice({
        type: "success",
        title: "Article Deleted",
        message: `"${product.name}" removed from active storefront catalogue. Historical orders remain preserved.`,
      });
    } catch (err: any) {
      setInventoryNotice({
        type: "error",
        title: "Delete Failed",
        message: err?.message || "Could not remove article from PostgreSQL.",
      });
    } finally {
      setDeletingProductId(null);
    }
  };

  // Filtered Catalogue Products
  const filteredCatalogueProducts = useMemo(() => {
    return products.filter((p) => {
      const search = catalogueSearch.toLowerCase();
      const matchesSearch =
        p.name.toLowerCase().includes(search) ||
        (p.sku && p.sku.toLowerCase().includes(search)) ||
        (p.brandName && p.brandName.toLowerCase().includes(search)) ||
        (p.brandShopName && p.brandShopName.toLowerCase().includes(search)) ||
        (p.brandLocation && p.brandLocation.toLowerCase().includes(search)) ||
        (p.brandContactPerson && p.brandContactPerson.toLowerCase().includes(search));

      const matchesCol =
        catalogueCollectionFilter === "all" ||
        inferProductCollection(p) === catalogueCollectionFilter;
      const matchesCat = catalogueCategoryFilter === "All" || p.category === catalogueCategoryFilter;
      const matchesBrand = catalogueBrandFilter === "All" || p.brandId === catalogueBrandFilter;

      return matchesSearch && matchesCol && matchesCat && matchesBrand;
    });
  }, [products, catalogueSearch, catalogueCollectionFilter, catalogueCategoryFilter, catalogueBrandFilter]);

  // Orders Filtered
  const filteredCustomerOrders = useMemo(() => {
    return orders.filter((o) => {
      const search = ordersSearch.toLowerCase();
      const matchesSearch = 
        o.id.toLowerCase().includes(search) ||
        o.customerName.toLowerCase().includes(search) ||
        o.customerPhone.includes(search) ||
        o.items.some((item) => (item.brandName || "").toLowerCase().includes(search));

      const matchesStatus = ordersStatusFilter === "all" || o.status === ordersStatusFilter;
      return matchesSearch && matchesStatus;
    });
  }, [orders, ordersSearch, ordersStatusFilter]);

  const handleUpdateOrderStatus = (orderId: string, status: Order["status"]) => {
    const updated = orders.map((o) => {
      if (o.id === orderId) {
        return { ...o, status };
      }
      return o;
    });
    onUpdateOrders(updated);
  };

  // --- REVENUE & ANALYTICS COMPUTATIONS ---
  const nonCancelledOrders = useMemo(() => orders.filter((o) => o.status !== "cancelled"), [orders]);

  const brandLeaderboard = useMemo(() => {
    const stats: Record<string, {
      brandId: string;
      brandName: string;
      shopName: string;
      contactPerson: string;
      phone: string;
      whatsapp: string;
      location: string;
      articlesCount: number;
      revenue: number;
      unitsSold: number;
      profitEst: number;
    }> = {};

    brandPartners.forEach((bp) => {
      const linked = products.filter((p) => p.brandId === bp.id);
      stats[bp.id] = {
        brandId: bp.id,
        brandName: bp.name,
        shopName: bp.shopName || bp.name,
        contactPerson: bp.contactPerson,
        phone: bp.phone,
        whatsapp: bp.whatsapp,
        location: bp.location,
        articlesCount: linked.length,
        revenue: 0,
        unitsSold: 0,
        profitEst: 0,
      };
    });

    nonCancelledOrders.forEach((o) => {
      o.items.forEach((item) => {
        const prod = products.find((p) => p.id === item.productId);
        const bId = item.brandId || prod?.brandId;
        if (bId && stats[bId]) {
          const qty = item.quantity || 1;
          const rev = item.price * qty;
          const baseCost = prod?.basePrice || item.price * 0.45;
          stats[bId].revenue += rev;
          stats[bId].unitsSold += qty;
          stats[bId].profitEst += (item.price - baseCost) * qty;
        }
      });
    });

    const totalRev = Object.values(stats).reduce((sum, b) => sum + b.revenue, 0) || 1;

    return Object.values(stats)
      .map((b) => ({
        ...b,
        sharePct: Math.round((b.revenue / totalRev) * 100),
      }))
      .sort((a, b) => b.revenue - a.revenue);
  }, [brandPartners, products, nonCancelledOrders]);

  const topBrandWinner = brandLeaderboard[0] || null;

  // Daily revenue chart breakdown
  const dailyBreakdown = useMemo(() => {
    const map: Record<string, { dateKey: string; dateObj: Date; revenue: number; orderCount: number; unitsSold: number; topBrand: string }> = {};

    nonCancelledOrders.forEach((o) => {
      const datePart = o.createdAt.split(",")[0].trim().replace(/-/g, " ");
      const parsed = new Date(datePart);
      const dateObj = isNaN(parsed.getTime()) ? new Date() : parsed;
      const dateKey = dateObj.toLocaleDateString("en-US", { month: "short", day: "numeric" });

      if (!map[dateKey]) {
        map[dateKey] = { dateKey, dateObj, revenue: 0, orderCount: 0, unitsSold: 0, topBrand: "" };
      }
      map[dateKey].revenue += o.totalAmount;
      map[dateKey].orderCount += 1;
      o.items.forEach((item) => {
        map[dateKey].unitsSold += item.quantity || 1;
        if (!map[dateKey].topBrand && item.brandName) {
          map[dateKey].topBrand = item.brandName;
        }
      });
    });

    return Object.values(map).sort((a, b) => a.dateObj.getTime() - b.dateObj.getTime());
  }, [nonCancelledOrders]);

  const totalPeriodRevenue = nonCancelledOrders.reduce((sum, o) => sum + o.totalAmount, 0);

  return (
    <div className="space-y-6">
      {/* Top Admin Hub Header Bar */}
      <div className={`p-6 rounded-3xl border shadow-sm transition-all flex flex-col md:flex-row md:items-center justify-between gap-4 ${
        isDark ? "bg-zinc-900/90 border-zinc-800 text-zinc-100" : "bg-white border-zinc-200 text-zinc-900"
      }`}>
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider bg-amber-500/10 text-amber-500 border border-amber-500/20">
              <ShieldCheck className="w-3.5 h-3.5" /> Multi-Brand Admin Portal
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              PostgreSQL Articles Database Live ({products.length} articles)
            </span>
            <span className="font-mono text-xs text-zinc-500 hidden sm:inline">|</span>
            <span className="text-xs font-mono font-bold text-emerald-400 hidden sm:inline">
              Zero Pre-Stock • On-Demand Sourcing Model
            </span>
          </div>
          <h2 className="font-display font-bold text-2xl tracking-tight flex items-center gap-2">
            <span>{brandName} Reseller Command Center</span>
          </h2>
          <p className="text-xs text-zinc-400 max-w-2xl">
            Storefront articles are sourced on-demand from collaborating brands. When a customer places an order, source the exact size & color from the brand owner via WhatsApp and deliver to the buyer.
          </p>
        </div>

        {/* Quick Hub Action CTAs */}
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            onClick={() => handleOpenAddCatalogue()}
            className="px-4 py-2.5 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 transition-all flex items-center gap-2 shadow-sm active:scale-95 cursor-pointer font-display"
            id="create-new-catalogue-btn"
          >
            <Plus className="w-4 h-4" />
            <span>Add Article & Brand to Catalogue</span>
          </button>
        </div>
      </div>

      {/* Primary Sub-Tabs Navigation */}
      <div className={`flex border-b overflow-x-auto gap-2 sm:gap-4 no-scrollbar ${isDark ? "border-zinc-800" : "border-zinc-200"}`}>
        <button
          onClick={() => setActiveTab("catalogue")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all whitespace-nowrap cursor-pointer ${
            activeTab === "catalogue"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-brands-product-catalogue"
        >
          <Layers className="w-4 h-4" />
          <span>Brand Collaboration & Product Catalogue ({products.length})</span>
        </button>

        <button
          onClick={() => setActiveTab("orders")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all relative whitespace-nowrap cursor-pointer ${
            activeTab === "orders"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-orders-placed"
        >
          <ShoppingBag className="w-4 h-4" />
          <span>Orders Placed & Brand Sourcing ({orders.length})</span>
          {orders.filter((o) => o.status === "pending").length > 0 && (
            <span className="bg-amber-500 text-zinc-950 font-mono text-[9px] w-4 h-4 rounded-full flex items-center justify-center font-bold animate-pulse shrink-0">
              {orders.filter((o) => o.status === "pending").length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab("reviews")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all whitespace-nowrap cursor-pointer ${
            activeTab === "reviews"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-customer-reviews"
        >
          <Star className="w-4 h-4" />
          <span>Customer Reviews ({reviews.length})</span>
        </button>

        <button
          onClick={() => setActiveTab("analytics")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all whitespace-nowrap cursor-pointer ${
            activeTab === "analytics"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-daily-revenue"
        >
          <BarChart3 className="w-4 h-4" />
          <span>Daily Revenue Analysis</span>
        </button>

        <button
          onClick={() => setActiveTab("calculator")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all whitespace-nowrap cursor-pointer ${
            activeTab === "calculator"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-calculator"
        >
          <CircleDollarSign className="w-4 h-4" />
          <span>Profit Planner</span>
        </button>

        <button
          onClick={() => setActiveTab("history")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all whitespace-nowrap cursor-pointer ${
            activeTab === "history"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-history"
        >
          <History className="w-4 h-4" />
          <span>Ledger</span>
        </button>

        <button
          onClick={() => setActiveTab("settings")}
          className={`pb-3 px-2 text-xs font-bold font-display flex items-center gap-2 border-b-2 transition-all whitespace-nowrap cursor-pointer ${
            activeTab === "settings"
              ? isDark ? "border-amber-400 text-amber-400 font-extrabold" : "border-zinc-950 text-zinc-950 font-extrabold"
              : isDark ? "border-transparent text-zinc-400 hover:text-zinc-200" : "border-transparent text-zinc-500 hover:text-zinc-900"
          }`}
          id="tab-settings"
        >
          <Sliders className="w-4 h-4" />
          <span>Settings</span>
        </button>
      </div>

      {/* ========================================================================= */}
      {/* COMBINED TAB: BRAND COLLABORATION & PRODUCT CATALOGUE (UNIFIED PAGE) */}
      {/* ========================================================================= */}
      {activeTab === "catalogue" && (
        <div className="space-y-6 animate-in fade-in duration-200" id="unified-brand-catalogue-page">
          {/* Quick Metrics Bar for Catalogue */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className={`p-4 rounded-2xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Active Catalogue Designs</span>
              <span className="font-display font-black text-2xl text-white block mt-1">{products.length} articles</span>
              <span className="text-[10px] text-zinc-400 font-mono">Ready for customer ordering</span>
            </div>

            <div className={`p-4 rounded-2xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Collaborating Brand Shops</span>
              <span className="font-display font-black text-2xl text-amber-400 block mt-1">{brandPartners.length} partners</span>
              <span className="text-[10px] text-zinc-400 font-mono">Bandra, Tirupur, Bengaluru, Delhi</span>
            </div>

            <div className={`p-4 rounded-2xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Avg. Reseller Margin</span>
              <span className="font-display font-black text-2xl text-emerald-400 block mt-1">
                {products.length > 0
                  ? `${Math.round(products.reduce((acc, p) => acc + ((p.price - p.basePrice) / p.price) * 100, 0) / products.length)}%`
                  : "58%"}
              </span>
              <span className="text-[10px] text-zinc-400 font-mono">Zero inventory capital risk</span>
            </div>

            <div className={`p-4 rounded-2xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Average Sourcing Lead Time</span>
              <span className="font-display font-black text-2xl text-white block mt-1">2-3 days</span>
              <span className="text-[10px] text-zinc-400 font-mono">From brand workshop to hub</span>
            </div>
          </div>

          {/* Storefront Hero Slideshow Selection & Showcase Manager */}
          <div className={`p-5 rounded-3xl border transition-all ${
            isDark ? "bg-zinc-900/90 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"
          }`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-zinc-800/80">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-mono font-black uppercase tracking-wider bg-amber-400 text-zinc-950">
                    <Flame className="w-3.5 h-3.5 fill-zinc-950" /> Storefront Hero Showcase
                  </span>
                  <span className="text-xs font-mono font-bold text-emerald-400">
                    {products.filter((p) => p.isFeatured).length} Articles Active in Slideshow
                  </span>
                </div>
                <h3 className="font-display font-bold text-base sm:text-lg text-white">
                  Trending &amp; Latest Collection Slideshow Manager
                </h3>
                <p className="text-xs text-zinc-400 max-w-2xl font-sans">
                  Articles selected here appear in the interactive right-hand slideshow on the Storefront hero. When customers click any slide or the &ldquo;View Article&rdquo; button, it takes them directly to that respective article to customize fit and order.
                </p>
              </div>

              {/* Quick Actions */}
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const anyFeatured = products.some((p) => p.isFeatured);
                    const updated = products.map((p, idx) => ({
                      ...p,
                      isFeatured: anyFeatured ? false : idx < 4,
                    }));
                    onUpdateProducts(updated);
                  }}
                  className="px-3 py-1.5 rounded-xl text-xs font-mono font-bold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 transition-all cursor-pointer"
                >
                  {products.some((p) => p.isFeatured) ? "Clear All Featured" : "Reset Top 4 Featured"}
                </button>
              </div>
            </div>

            {/* Currently Featured Articles Strip */}
            <div className="pt-4">
              <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block mb-3">
                Live Slideshow Sequence on Storefront:
              </span>

              {products.filter((p) => p.isFeatured).length === 0 ? (
                <div className="p-4 rounded-2xl bg-zinc-950/60 border border-dashed border-zinc-800 text-center space-y-2">
                  <p className="text-xs text-zinc-400">
                    No articles currently selected for the Hero Slideshow. (Default top 4 articles will be shown as fallback).
                  </p>
                  <p className="text-[11px] text-amber-400 font-mono">
                    Click &ldquo;Feature in Hero&rdquo; on any article below to add it to the storefront slideshow.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {products.filter((p) => p.isFeatured).map((item, idx) => (
                    <div
                      key={item.id}
                      className="p-3 rounded-2xl bg-zinc-950/80 border border-amber-500/30 flex items-center justify-between gap-3 group relative overflow-hidden"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-5 h-5 rounded-full bg-amber-400 text-zinc-950 font-mono text-[10px] font-black flex items-center justify-center shrink-0">
                          {idx + 1}
                        </span>
                        <div className="w-10 h-10 rounded-xl overflow-hidden bg-zinc-900 border border-zinc-800 shrink-0">
                          <img
                            src={getProductColorImage(item) || item.images[0]}
                            alt={item.name}
                            className="w-full h-full object-cover"
                          />
                        </div>
                        <div className="min-w-0">
                          <h5 className="font-display font-bold text-xs text-white truncate">{item.name}</h5>
                          <span className="text-[10px] font-mono text-amber-400 block font-bold">
                            {currencySymbol}{item.price} &bull; {item.category}
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleToggleFeaturedArticle(item.id)}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10 transition-colors shrink-0 cursor-pointer"
                        title="Remove from Hero Slideshow"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Unified Filter, Search & View Controls */}
          <div className={`p-4 rounded-2xl border flex flex-col md:flex-row items-center justify-between gap-4 ${
            isDark ? "bg-zinc-900/60 border-zinc-800" : "bg-white border-zinc-200"
          }`}>
            <div className="flex items-center gap-3 flex-wrap w-full md:w-auto">
              {/* View switch: Article Matrix vs Partner Shops */}
              <div className="inline-flex rounded-xl p-1 bg-zinc-950/60 border border-zinc-800">
                <button
                  onClick={() => setCatalogueView("articles")}
                  className={`px-3 py-1.5 text-xs font-mono rounded-lg transition-all flex items-center gap-1.5 cursor-pointer ${
                    catalogueView === "articles" ? "bg-amber-400 text-zinc-950 font-bold shadow-sm" : "text-zinc-400 hover:text-white"
                  }`}
                >
                  <Package className="w-3.5 h-3.5" />
                  <span>Articles & Sourcing Matrix</span>
                </button>
                <button
                  onClick={() => setCatalogueView("shops")}
                  className={`px-3 py-1.5 text-xs font-mono rounded-lg transition-all flex items-center gap-1.5 cursor-pointer ${
                    catalogueView === "shops" ? "bg-amber-400 text-zinc-950 font-bold shadow-sm" : "text-zinc-400 hover:text-white"
                  }`}
                >
                  <Store className="w-3.5 h-3.5" />
                  <span>Partner Shops Directory ({brandPartners.length})</span>
                </button>
              </div>

              {/* Collection Filter (Men's vs Women's) */}
              <div className="inline-flex rounded-xl p-1 bg-zinc-950/60 border border-zinc-800">
                {([
                  { id: "all", label: "All" },
                  { id: "men", label: "Men's" },
                  { id: "women", label: "Women's" },
                ] as const).map((colOpt) => (
                  <button
                    key={colOpt.id}
                    type="button"
                    onClick={() => {
                      setCatalogueCollectionFilter(colOpt.id);
                      setCatalogueCategoryFilter("All");
                    }}
                    className={`px-2.5 py-1 text-xs font-mono rounded-lg transition-all cursor-pointer ${
                      catalogueCollectionFilter === colOpt.id
                        ? colOpt.id === "women"
                          ? "bg-rose-500 text-white font-bold"
                          : colOpt.id === "men"
                          ? "bg-sky-500 text-zinc-950 font-bold"
                          : "bg-emerald-500 text-zinc-950 font-bold"
                        : "text-zinc-400 hover:text-white"
                    }`}
                  >
                    {colOpt.label}
                  </button>
                ))}
              </div>

              {/* Category Filter */}
              <select
                value={catalogueCategoryFilter}
                onChange={(e) => setCatalogueCategoryFilter(e.target.value)}
                className="px-3 py-1.5 bg-zinc-950 border border-zinc-800 rounded-xl text-xs font-mono text-white outline-none focus:border-amber-400 cursor-pointer"
              >
                <option value="All">All Categories</option>
                {(catalogueCollectionFilter === "men"
                  ? MEN_CATEGORIES
                  : catalogueCollectionFilter === "women"
                  ? WOMEN_CATEGORIES
                  : CATEGORIES.filter((c) => c !== "All")
                ).map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>

              {/* Brand Filter */}
              <select
                value={catalogueBrandFilter}
                onChange={(e) => setCatalogueBrandFilter(e.target.value)}
                className="px-3 py-1.5 bg-zinc-950 border border-zinc-800 rounded-xl text-xs font-mono text-white outline-none focus:border-amber-400 cursor-pointer"
              >
                <option value="All">All Partner Brands ({brandPartners.length})</option>
                {brandPartners.map((bp) => (
                  <option key={bp.id} value={bp.id}>{bp.name} ({bp.shopName})</option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-3 w-full md:w-auto justify-end">
              <div className="relative w-full md:w-64">
                <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={catalogueSearch}
                  onChange={(e) => setCatalogueSearch(e.target.value)}
                  placeholder="Search article, brand, contact, SKU..."
                  className="w-full pl-9 pr-3 py-1.5 bg-zinc-950/60 border border-zinc-800 rounded-xl text-xs font-mono text-white placeholder-zinc-500 focus:border-amber-400 outline-none"
                />
              </div>

              <button
                onClick={() => handleOpenAddCatalogue()}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 font-display transition-all flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>New Article</span>
              </button>
            </div>
          </div>

          {/* PostgreSQL-Confirmed Inventory & Catalogue Feedback Banner */}
          {inventoryNotice && (
            <div
              id="merchant-inventory-toast"
              role="status"
              aria-live="polite"
              className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 animate-in fade-in duration-200 ${
                inventoryNotice.type === "success"
                  ? isDark
                    ? "bg-emerald-950/60 border-emerald-500/40 text-emerald-200"
                    : "bg-emerald-50 border-emerald-300 text-emerald-950"
                  : isDark
                  ? "bg-rose-950/60 border-rose-500/40 text-rose-200"
                  : "bg-rose-50 border-rose-300 text-rose-950"
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {inventoryNotice.type === "success" ? (
                  <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                )}
                <div className="text-xs font-mono">
                  <span className="font-bold mr-1.5">{inventoryNotice.title}:</span>
                  <span>{inventoryNotice.message}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInventoryNotice(null)}
                className="p-1 rounded-lg opacity-70 hover:opacity-100 cursor-pointer shrink-0"
                title="Dismiss notification"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* VIEW 1: ARTICLES & SOURCING MATRIX */}
          {catalogueView === "articles" && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {filteredCatalogueProducts.map((p) => {
                  const matchedBrand = brandPartners.find((b) => b.id === p.brandId);
                  const bName = p.brandName || matchedBrand?.name || "Independent Workshop";
                  const bShop = p.brandShopName || matchedBrand?.shopName || bName;
                  const bContact = p.brandContactPerson || matchedBrand?.contactPerson || "Shop Owner";
                  const bPhone = p.brandPhone || matchedBrand?.phone || "+91 98765 43210";
                  const bWhatsapp = p.brandWhatsapp || matchedBrand?.whatsapp || bPhone;
                  const bLoc = p.brandLocation || matchedBrand?.location || "India";
                  const marginAmt = p.price - p.basePrice;
                  const marginPct = p.price > 0 ? Math.round((marginAmt / p.price) * 100) : 0;

                  return (
                    <div
                      key={p.id}
                      className={`rounded-3xl border overflow-hidden flex flex-col justify-between transition-all ${
                        isDark ? "bg-zinc-900/80 border-zinc-800 hover:border-zinc-700" : "bg-white border-zinc-200 shadow-sm hover:border-zinc-300"
                      }`}
                    >
                      {(() => {
                        const activeColor = cardSelectedColors[p.id] || p.colors[0]?.name || "";
                        const frontImg = getProductColorImage(p, activeColor);
                        const backImg = getProductBackImage(p, activeColor);
                        const hasBackView = Boolean(backImg && backImg !== frontImg);
                        const currentSide = cardViewSides[p.id] === "back" && hasBackView ? "back" : "front";
                        const activeImg = currentSide === "back" ? backImg : frontImg;

                        return (
                          <div>
                            {/* Image & Category Overlay */}
                            <div className="relative aspect-video bg-zinc-950 overflow-hidden">
                              <img
                                src={activeImg}
                                alt={`${p.name} (${currentSide === "back" ? "Back Print" : "Front View"}) in ${activeColor}`}
                                className="w-full h-full object-cover transition-all duration-300"
                                referrerPolicy="no-referrer"
                              />
                              <div className="absolute top-3 left-3 flex gap-1.5 flex-wrap">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-black ${
                                    inferProductCollection(p) === "women"
                                      ? "bg-rose-500 text-white"
                                      : "bg-sky-500 text-zinc-950"
                                  }`}
                                >
                                  {inferProductCollection(p) === "women" ? "Women's" : "Men's"}
                                </span>
                                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold bg-zinc-950/80 text-white backdrop-blur-md border border-zinc-800">
                                  {p.category}
                                </span>
                                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold bg-amber-400 text-zinc-950">
                                  {bName}
                                </span>
                              </div>

                              {/* Hero Slideshow Toggle Button */}
                              <div className="absolute top-3 right-3 z-10">
                                <button
                                  type="button"
                                  onClick={() => handleToggleFeaturedArticle(p.id)}
                                  className={`px-2.5 py-1 rounded-full text-[10px] font-mono font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-md ${
                                    p.isFeatured
                                      ? "bg-amber-400 text-zinc-950 font-black ring-2 ring-amber-400/50 shadow-amber-500/20"
                                      : "bg-zinc-950/80 hover:bg-zinc-800 text-zinc-300 border border-zinc-700 hover:text-white"
                                  }`}
                                  title={p.isFeatured ? "Featured in Storefront Hero Slideshow (Click to remove)" : "Click to feature this article in Storefront Hero Slideshow"}
                                >
                                  <Flame className={`w-3.5 h-3.5 ${p.isFeatured ? "fill-zinc-950 text-zinc-950" : "text-amber-400"}`} />
                                  <span>{p.isFeatured ? "★ In Hero Slideshow" : "☆ Feature in Hero"}</span>
                                </button>
                              </div>
                              <div className="absolute bottom-3 left-3 flex items-center gap-1.5 flex-wrap">
                                {activeColor && (
                                  <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold bg-zinc-950/90 text-amber-300 border border-zinc-700">
                                    Colour: {activeColor}
                                  </span>
                                )}
                                {hasBackView && (
                                  <div className="inline-flex items-center p-0.5 rounded-lg bg-zinc-950/90 border border-zinc-700">
                                    <button
                                      type="button"
                                      onClick={() => setCardViewSides((prev) => ({ ...prev, [p.id]: "front" }))}
                                      className={`px-2 py-0.5 rounded text-[9px] font-mono font-bold cursor-pointer ${
                                        currentSide === "front" ? "bg-emerald-500 text-zinc-950" : "text-zinc-300 hover:text-white"
                                      }`}
                                    >
                                      Front
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setCardViewSides((prev) => ({ ...prev, [p.id]: "back" }))}
                                      className={`px-2 py-0.5 rounded text-[9px] font-mono font-bold cursor-pointer ${
                                        currentSide === "back" ? "bg-emerald-500 text-zinc-950" : "text-zinc-300 hover:text-white"
                                      }`}
                                    >
                                      Back Print
                                    </button>
                                  </div>
                                )}
                              </div>
                              <div className="absolute bottom-3 right-3">
                                {(() => {
                                  const isAvailableNow = p.isAvailable && p.stockCount > 0;
                                  return (
                                    <span
                                      className={`px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold shadow-sm ${
                                        isAvailableNow
                                          ? "bg-emerald-500 text-zinc-950"
                                          : "bg-rose-600 text-white"
                                      }`}
                                    >
                                      {isAvailableNow
                                        ? `Available • ${p.stockCount} left`
                                        : "Out of Stock"}
                                    </span>
                                  );
                                })()}
                              </div>
                            </div>

                            {/* Article Info */}
                            <div className="p-5 space-y-4">
                              <div className="flex items-start justify-between gap-2">
                                <div>
                                  <h4
                                    className={`font-display font-bold text-lg leading-snug ${
                                      isDark ? "text-white" : "text-zinc-900"
                                    }`}
                                  >
                                    {p.name}
                                  </h4>
                                  <span className="text-[10px] font-mono text-zinc-400">
                                    SKU: {p.sku || "N/A"}
                                  </span>
                                </div>
                                {(() => {
                                  const isAvailableNow = p.isAvailable && p.stockCount > 0;
                                  return (
                                    <span
                                      id={`merchant-stock-status-${p.id}`}
                                      className={`px-2.5 py-1 rounded-xl text-[10px] font-mono font-bold uppercase tracking-wider shrink-0 border ${
                                        isAvailableNow
                                          ? isDark
                                            ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                                            : "bg-emerald-50 text-emerald-700 border-emerald-300"
                                          : isDark
                                          ? "bg-rose-500/15 text-rose-300 border-rose-500/40"
                                          : "bg-rose-50 text-rose-700 border-rose-300"
                                      }`}
                                    >
                                      {isAvailableNow ? "Available" : "Out of Stock"}
                                    </span>
                                  );
                                })()}
                              </div>

                              <p className={`text-xs line-clamp-2 leading-relaxed font-sans ${isDark ? "text-zinc-400" : "text-zinc-600"}`}>
                                {p.description}
                              </p>

                              {/* Sourcing Partner & Contact Box */}
                              <div
                                className={`p-3.5 rounded-2xl border text-xs font-mono space-y-1.5 ${
                                  isDark
                                    ? "bg-zinc-950/80 border-zinc-800"
                                    : "bg-zinc-50 border-zinc-200"
                                }`}
                              >
                                <div className="flex items-center justify-between text-amber-500 font-bold">
                                  <span className="flex items-center gap-1.5">
                                    <Store className="w-3.5 h-3.5" />
                                    {bName}
                                  </span>
                                  <span className="text-[10px] text-zinc-400">{bLoc}</span>
                                </div>
                                <div
                                  className={`text-[11px] flex items-center justify-between ${
                                    isDark ? "text-zinc-300" : "text-zinc-700"
                                  }`}
                                >
                                  <span>
                                    Contact:{" "}
                                    <strong className={isDark ? "text-white" : "text-zinc-900"}>
                                      {bContact}
                                    </strong>
                                  </span>
                                  <span className="text-zinc-400">{bPhone}</span>
                                </div>
                              </div>

                              {/* Inventory & Stock Management Controls */}
                              {(() => {
                                const isAvailableNow = p.isAvailable && p.stockCount > 0;
                                const isSavingThis = Boolean(savingStockIds[p.id]);
                                const draftVal = stockDrafts[p.id] ?? String(p.stockCount);
                                const cardError = stockCardErrors[p.id];

                                return (
                                  <div
                                    id={`merchant-inventory-controls-${p.id}`}
                                    className={`p-3.5 rounded-2xl border space-y-2.5 text-xs font-mono ${
                                      isDark
                                        ? "bg-zinc-950/85 border-zinc-800"
                                        : "bg-zinc-50 border-zinc-200"
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-[10px] uppercase font-bold tracking-wider text-zinc-400">
                                        Stock Inventory
                                      </span>
                                      <span
                                        id={`merchant-stock-count-${p.id}`}
                                        className={`text-xs font-bold ${
                                          isAvailableNow
                                            ? isDark
                                              ? "text-emerald-400"
                                              : "text-emerald-700"
                                            : isDark
                                            ? "text-rose-400"
                                            : "text-rose-700"
                                        }`}
                                      >
                                        Current: {p.stockCount} unit{p.stockCount === 1 ? "" : "s"}
                                      </span>
                                    </div>

                                    <div className="flex items-center gap-2">
                                      <input
                                        id={`merchant-stock-input-${p.id}`}
                                        type="number"
                                        min={0}
                                        step={1}
                                        disabled={isSavingThis}
                                        value={draftVal}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setStockDrafts((prev) => ({ ...prev, [p.id]: val }));
                                          if (stockCardErrors[p.id]) {
                                            setStockCardErrors((prev) => {
                                              const copy = { ...prev };
                                              delete copy[p.id];
                                              return copy;
                                            });
                                          }
                                        }}
                                        aria-label={`Stock quantity for ${p.name}`}
                                        className={`w-24 px-2.5 py-1.5 rounded-xl border text-xs font-bold outline-none focus:border-amber-400 disabled:opacity-50 ${
                                          isDark
                                            ? "bg-zinc-900 border-zinc-700 text-white"
                                            : "bg-white border-zinc-300 text-zinc-900"
                                        }`}
                                      />
                                      <button
                                        id={`merchant-save-stock-${p.id}`}
                                        type="button"
                                        disabled={isSavingThis}
                                        onClick={() => {
                                          const check = validateStockInput(draftVal);
                                          if (!check.ok) {
                                            setStockCardErrors((prev) => ({
                                              ...prev,
                                              [p.id]: (check as { ok: false; error: string }).error,
                                            }));
                                            return;
                                          }
                                          void commitProductStockToPostgres(p, check.value, "save");
                                        }}
                                        className="flex-1 px-3 py-1.5 rounded-xl text-[11px] font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                      >
                                        {isSavingThis ? (
                                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                        ) : (
                                          <Save className="w-3.5 h-3.5" />
                                        )}
                                        <span>Save Stock</span>
                                      </button>
                                    </div>

                                    <div className="grid grid-cols-2 gap-2">
                                      <button
                                        id={`merchant-mark-oos-${p.id}`}
                                        type="button"
                                        disabled={isSavingThis || (!p.isAvailable && p.stockCount === 0)}
                                        onClick={() => {
                                          setStockDrafts((prev) => ({ ...prev, [p.id]: "0" }));
                                          void commitProductStockToPostgres(p, 0, "out_of_stock");
                                        }}
                                        className={`px-2.5 py-1.5 rounded-xl text-[10px] font-bold border transition-all flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                          isDark
                                            ? "bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border-rose-500/30"
                                            : "bg-rose-50 hover:bg-rose-100 text-rose-700 border-rose-200"
                                        }`}
                                      >
                                        <Ban className="w-3 h-3 shrink-0" />
                                        <span>Mark Out of Stock</span>
                                      </button>

                                      <button
                                        id={`merchant-restock-${p.id}`}
                                        type="button"
                                        disabled={isSavingThis}
                                        onClick={() => {
                                          const check = validateStockInput(draftVal);
                                          if (!check.ok) {
                                            setStockCardErrors((prev) => ({
                                              ...prev,
                                              [p.id]: (check as { ok: false; error: string }).error,
                                            }));
                                            return;
                                          }
                                          const targetStock = check.value > 0 ? check.value : 10;
                                          setStockDrafts((prev) => ({
                                            ...prev,
                                            [p.id]: String(targetStock),
                                          }));
                                          void commitProductStockToPostgres(p, targetStock, "restock");
                                        }}
                                        title="Restock using the entered stock quantity (or 10 if currently 0) and mark Available"
                                        className={`px-2.5 py-1.5 rounded-xl text-[10px] font-bold border transition-all flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                          isDark
                                            ? "bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border-emerald-500/30"
                                            : "bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200"
                                        }`}
                                      >
                                        <CheckCircle className="w-3 h-3 shrink-0" />
                                        <span>Restock / Mark Available</span>
                                      </button>
                                    </div>

                                    {cardError && (
                                      <div
                                        role="alert"
                                        className="text-[10px] text-rose-400 font-bold leading-snug pt-0.5"
                                      >
                                        {cardError}
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}

                              {/* Sizes Available */}
                              <div className="space-y-1.5">
                                <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">
                                  Sizes Available from Brand:
                                </span>
                                <div className="flex flex-wrap gap-1.5">
                                  {p.sizes.map((sz) => (
                                    <span
                                      key={sz}
                                      className={`px-2 py-0.5 rounded-lg text-xs font-mono font-bold border ${
                                        isDark
                                          ? "bg-zinc-800 text-zinc-200 border-zinc-700"
                                          : "bg-zinc-100 text-zinc-800 border-zinc-200"
                                      }`}
                                    >
                                      {sz}
                                    </span>
                                  ))}
                                </div>
                              </div>

                              {/* Colors Available (Interactive Click-to-Switch Article Image) */}
                              <div className="space-y-1.5">
                                <div className="flex justify-between items-center text-[10px] font-mono">
                                  <span className="uppercase text-zinc-400 font-bold">
                                    Colours (Click to Preview):
                                  </span>
                                  <span className="text-amber-500 font-bold">
                                    {activeColor}
                                  </span>
                                </div>
                                <div className="flex flex-wrap gap-1.5">
                                  {p.colors.map((c, i) => {
                                    const isSelected = activeColor.toLowerCase() === c.name.toLowerCase();
                                    return (
                                      <button
                                        key={i}
                                        type="button"
                                        onClick={() => setCardSelectedColors((prev) => ({ ...prev, [p.id]: c.name }))}
                                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-[10px] font-mono transition-all cursor-pointer ${
                                          isSelected
                                            ? "bg-amber-400/20 text-amber-400 border border-amber-400/60 shadow-sm"
                                            : isDark
                                            ? "bg-zinc-950/80 border border-zinc-800 text-zinc-400 hover:text-white hover:border-zinc-700"
                                            : "bg-zinc-50 border border-zinc-200 text-zinc-600 hover:text-zinc-900"
                                        }`}
                                        title={`Switch article preview to ${c.name}`}
                                      >
                                        <span
                                          className={`w-2.5 h-2.5 rounded-full border ${
                                            isSelected ? "ring-2 ring-amber-400 scale-110" : "border-white/20"
                                          }`}
                                          style={{ backgroundColor: c.hex }}
                                        />
                                        <span className={isSelected ? (isDark ? "font-bold text-white" : "font-bold text-zinc-900") : ""}>{c.name}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>

                              {/* Sourcing Cost & Retail Price Grid */}
                              <div className={`grid grid-cols-2 gap-2 text-xs font-mono pt-2 border-t ${isDark ? "border-zinc-800" : "border-zinc-200"}`}>
                                <div className={`p-2.5 rounded-xl border ${isDark ? "bg-zinc-950/60 border-zinc-800" : "bg-zinc-50 border-zinc-200"}`}>
                                  <span className="text-[9px] uppercase text-zinc-400 block font-bold">Wholesale Sourcing</span>
                                  <span className={`font-bold ${isDark ? "text-zinc-200" : "text-zinc-800"}`}>{currencySymbol}{p.basePrice}</span>
                                </div>
                                <div className={`p-2.5 rounded-xl border ${isDark ? "bg-zinc-950/60 border-zinc-800" : "bg-zinc-50 border-zinc-200"}`}>
                                  <span className="text-[9px] uppercase text-zinc-400 block font-bold">Customer Retail Price</span>
                                  <span className="text-amber-500 font-bold">{currencySymbol}{p.price}</span>
                                  <span className="text-[9px] text-emerald-500 block">+{marginPct}% margin</span>
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })()}

                      {/* Card Action Footer */}
                      <div className={`p-5 pt-0 flex items-center justify-between gap-2 border-t mt-3 pt-3 ${isDark ? "border-zinc-800/60" : "border-zinc-200"}`}>
                        {/* 1-Click Source from Brand Trigger */}
                        <button
                          onClick={() => handleOpenSourcingModal(p)}
                          className="px-3.5 py-2 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 font-display transition-all flex items-center gap-1.5 cursor-pointer shadow-sm active:scale-95 flex-1 justify-center"
                        >
                          <Smartphone className="w-3.5 h-3.5" />
                          <span>Contact Brand / Source</span>
                        </button>

                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => handleOpenAddCatalogue(p)}
                            className={`p-2 rounded-xl transition-colors cursor-pointer ${
                              isDark
                                ? "text-zinc-400 hover:text-white hover:bg-zinc-800"
                                : "text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100"
                            }`}
                            title="Edit Catalogue Entry & Brand Details"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                          {deletingConfirmId === p.id ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={deletingProductId === p.id}
                                onClick={() => void handleDeleteProduct(p)}
                                className="px-2 py-1 rounded-lg text-[10px] font-mono font-bold bg-rose-600 hover:bg-rose-500 text-white cursor-pointer disabled:opacity-50"
                              >
                                {deletingProductId === p.id ? "..." : "Confirm"}
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeletingConfirmId(null)}
                                className="px-1.5 py-1 rounded-lg text-[10px] font-mono text-zinc-400 hover:text-white cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setDeletingConfirmId(p.id)}
                              className={`p-2 rounded-xl transition-colors cursor-pointer ${
                                isDark
                                  ? "text-zinc-400 hover:text-red-400 hover:bg-zinc-800"
                                  : "text-zinc-500 hover:text-red-600 hover:bg-zinc-100"
                              }`}
                              title="Delete Article"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* VIEW 2: PARTNER SHOPS & WORKSHOPS DIRECTORY */}
          {catalogueView === "shops" && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {brandPartners.map((bp) => {
                  const partnerArticles = products.filter((p) => p.brandId === bp.id);
                  return (
                    <div
                      key={bp.id}
                      className={`p-6 rounded-3xl border transition-all ${
                        isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex items-center gap-3.5">
                          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-400 font-black text-xl flex items-center justify-center shrink-0">
                            {bp.name.charAt(0)}
                          </div>
                          <div>
                            <h4 className="font-display font-bold text-lg text-white">{bp.name}</h4>
                            <span className="text-xs text-zinc-400 font-mono">
                              {bp.shopName || bp.name} • {bp.location}
                            </span>
                          </div>
                        </div>

                        <span className="px-2.5 py-1 rounded-full text-xs font-mono font-bold bg-zinc-800 text-amber-400 border border-zinc-700">
                          {partnerArticles.length} Designs Listed
                        </span>
                      </div>

                      {/* Contact & Terms Box */}
                      <div className="my-4 p-4 rounded-2xl bg-zinc-950/80 border border-zinc-800 text-xs font-mono space-y-2 text-zinc-300">
                        <p className="flex items-center justify-between">
                          <span className="text-zinc-400">Workshop Owner / Contact:</span>
                          <strong className="text-white">{bp.contactPerson}</strong>
                        </p>
                        <p className="flex items-center justify-between">
                          <span className="text-zinc-400">WhatsApp / Phone:</span>
                          <span className="text-amber-400">{bp.whatsapp || bp.phone}</span>
                        </p>
                        <p className="flex items-center justify-between">
                          <span className="text-zinc-400">Shop / Mill Location:</span>
                          <span>{bp.location}</span>
                        </p>
                        <p className="flex items-center justify-between">
                          <span className="text-zinc-400">Sourcing Lead Time:</span>
                          <strong className="text-emerald-400">{bp.leadTimeDays || 2} business days</strong>
                        </p>
                        {bp.notes && (
                          <p className="text-[11px] text-zinc-400 italic pt-1 border-t border-zinc-800/80">
                            "{bp.notes}"
                          </p>
                        )}
                      </div>

                      {/* Articles supplied by this brand */}
                      <div className="space-y-2 mb-4">
                        <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">
                          Articles Sourced from this Workshop:
                        </span>
                        <div className="space-y-1.5">
                          {partnerArticles.length === 0 ? (
                            <p className="text-xs text-zinc-500 italic">No designs listed under this workshop yet.</p>
                          ) : (
                            partnerArticles.map((art) => (
                              <div
                                key={art.id}
                                className="p-2.5 rounded-xl bg-zinc-950/40 border border-zinc-800 flex items-center justify-between text-xs font-mono"
                              >
                                <span className="font-bold text-white truncate max-w-[200px]">{art.name}</span>
                                <div className="flex items-center gap-2">
                                  <span className="text-zinc-400">Cost: {currencySymbol}{art.basePrice}</span>
                                  <button
                                    onClick={() => handleOpenSourcingModal(art)}
                                    className="text-[10px] text-amber-400 hover:underline cursor-pointer font-bold"
                                  >
                                    Source ➔
                                  </button>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="pt-3 border-t border-zinc-800 flex items-center justify-between gap-3">
                        <a
                          href={`https://wa.me/${(bp.whatsapp || bp.phone).replace(/[^0-9]/g, "")}`}
                          target="_blank"
                          rel="noreferrer"
                          className="px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 border border-emerald-500/20 transition-all flex items-center gap-1.5"
                        >
                          <Smartphone className="w-3.5 h-3.5" />
                          <span>WhatsApp Brand Owner</span>
                        </a>

                        <button
                          onClick={() => {
                            setFormIsNewBrand(false);
                            setFormSelectedBrandId(bp.id);
                            handleOpenAddCatalogue();
                          }}
                          className="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 font-display transition-all flex items-center gap-1.5 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add Article under {bp.name}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: ORDERS PLACED & BRAND SOURCING */}
      {/* ========================================================================= */}
      {activeTab === "orders" && (
        <div className="space-y-6 animate-in fade-in duration-200" id="orders-placed-panel">
          {/* Orders Header & Search Bar */}
          <div className={`p-4 rounded-2xl border flex flex-col sm:flex-row items-center justify-between gap-4 ${
            isDark ? "bg-zinc-900/60 border-zinc-800" : "bg-white border-zinc-200"
          }`}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-mono uppercase text-zinc-400 font-bold mr-1">Fulfillment Status:</span>
              {["all", "pending", "confirmed", "processing", "shipped", "completed", "cancelled"].map((st) => (
                <button
                  key={st}
                  onClick={() => setOrdersStatusFilter(st)}
                  className={`px-2.5 py-1 text-xs font-mono rounded-lg capitalize transition-all cursor-pointer ${
                    ordersStatusFilter === st
                      ? "bg-amber-400 text-zinc-950 font-bold shadow-sm"
                      : "bg-zinc-800/60 text-zinc-400 hover:text-white border border-zinc-800"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={ordersSearch}
                onChange={(e) => setOrdersSearch(e.target.value)}
                placeholder="Search order ID, customer, brand..."
                className="pl-9 pr-3 py-1.5 bg-zinc-950/40 border border-zinc-800 rounded-xl text-xs font-mono text-white placeholder-zinc-500 focus:border-amber-400 outline-none w-64"
              />
            </div>
          </div>

          {orderActionError && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs font-mono">
              {orderActionError}
            </div>
          )}

          {/* Orders List with Direct 1-Click WhatsApp Sourcing from Brand */}
          <div className="space-y-4">
            {filteredCustomerOrders.length === 0 ? (
              <div className={`p-12 text-center rounded-3xl border ${isDark ? "bg-zinc-900/40 border-zinc-800" : "bg-white border-zinc-200"}`}>
                <ShoppingBag className="w-10 h-10 text-zinc-600 mx-auto mb-3" />
                <h4 className="font-display font-bold text-lg text-white">No Orders Found</h4>
                <p className="text-xs text-zinc-400 mt-1">No customer orders match your search and status criteria.</p>
              </div>
            ) : (
              filteredCustomerOrders.map((o) => (
                <div
                  key={o.id}
                  className={`p-6 rounded-3xl border transition-all ${
                    isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"
                  }`}
                >
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-zinc-800/80">
                    <div className="space-y-1">
                      <div className="flex items-center gap-3 flex-wrap">
                        <span className="font-mono font-bold text-amber-400 text-sm">{o.id}</span>
                        <span className="text-xs font-mono text-zinc-400">{o.createdAt}</span>
                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase ${
                          o.status === "completed"
                            ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                            : o.status === "confirmed" || o.status === "processing"
                            ? "bg-sky-500/20 text-sky-400 border border-sky-500/30"
                            : o.status === "shipped"
                            ? "bg-purple-500/20 text-purple-400 border border-purple-500/30"
                            : o.status === "cancelled"
                            ? "bg-red-500/20 text-red-400 border border-red-500/30"
                            : "bg-amber-500/20 text-amber-400 border border-amber-500/30"
                        }`}>
                          {o.status === "pending" ? "New Order (Needs Brand Sourcing)" : o.status}
                        </span>
                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase ${
                          o.paymentStatus === "paid"
                            ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
                            : "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                        }`}>
                          {o.paymentStatus === "paid"
                            ? "Payment: Paid ✓"
                            : o.paymentChannel === "cod"
                            ? "COD (Unpaid)"
                            : "Pending Verification"}
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase bg-zinc-800 text-zinc-300">
                          {o.deliveryMethod === "delivery" ? "🚚 Home Delivery" : "🏬 Studio Pickup"}
                        </span>
                        {(o.isGuest || !o.userId) && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold uppercase bg-zinc-800/90 text-zinc-300 border border-zinc-700">
                            Guest
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono text-zinc-300">
                        <span>Customer: <strong className="text-white">{o.customerName}</strong></span>
                        <span>•</span>
                        <span>Phone: <strong className="text-white">{o.customerPhone}</strong></span>
                        {o.customerEmail && (
                          <>
                            <span>•</span>
                            <span>Email: <strong className="text-emerald-300">{o.customerEmail}</strong></span>
                          </>
                        )}
                        {(o.razorpayPaymentId || o.transactionId) && (
                          <>
                            <span>•</span>
                            <span>
                              Ref:{" "}
                              <strong className="text-amber-300">
                                {o.razorpayPaymentId || o.transactionId}
                              </strong>
                            </span>
                          </>
                        )}
                        {o.customerAddress && (
                          <>
                            <span>•</span>
                            <span className="text-zinc-400 truncate max-w-xs">{o.customerAddress}</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-right">
                      <div>
                        <span className="text-[10px] text-zinc-400 uppercase tracking-wider font-mono block">Order Total</span>
                        <span className="text-xl font-black font-mono text-amber-400">
                          {currencySymbol}{o.totalAmount.toLocaleString()}
                        </span>
                      </div>

                      {o.paymentStatus !== "paid" && o.status !== "cancelled" && (
                        <button
                          type="button"
                          onClick={() => handleVerifyOrderPayment(o)}
                          disabled={verifyingOrderId === o.id}
                          className="px-3 py-1.5 bg-emerald-500 hover:bg-emerald-400 text-zinc-950 rounded-xl text-xs font-display font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-all"
                          id={`verify-payment-btn-${o.id}`}
                        >
                          <CheckCircle className="w-3.5 h-3.5" />
                          <span>
                            {verifyingOrderId === o.id
                              ? "Verifying..."
                              : o.paymentChannel === "cod"
                              ? "Mark COD Paid"
                              : "Verify UPI / Payment"}
                          </span>
                        </button>
                      )}

                      <select
                        value={o.status}
                        onChange={(e) => handleUpdateOrderStatus(o.id, e.target.value as Order["status"])}
                        className="px-3 py-1.5 bg-zinc-950 border border-zinc-700 rounded-xl text-xs font-mono text-white outline-none cursor-pointer focus:border-amber-400"
                      >
                        <option value="pending">Pending Sourcing</option>
                        <option value="processing">Sourced from Brand</option>
                        <option value="confirmed">Confirmed</option>
                        <option value="shipped">Shipped to Customer</option>
                        <option value="completed">Completed / Delivered</option>
                        <option value="cancelled">Cancelled</option>
                      </select>
                    </div>
                  </div>

                  {/* Customer Confirmations & Payment Bill Mail Status Row */}
                  <div className="mt-4 p-3.5 rounded-2xl bg-zinc-950/70 border border-zinc-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-[11px] font-mono">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-zinc-400 uppercase font-bold text-[10px] mr-1">
                        Confirmations &amp; Bill:
                      </span>
                      {[
                        { label: "WhatsApp", ch: o.dispatchStatus?.whatsapp },
                        { label: "SMS", ch: o.dispatchStatus?.sms },
                        { label: "Email", ch: o.dispatchStatus?.email },
                        { label: "Bill Mailed", ch: o.dispatchStatus?.billEmail },
                      ].map((item) => (
                        <span
                          key={item.label}
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                            item.ch?.delivered
                              ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                              : item.ch?.status === "uncertain"
                              ? "bg-orange-500/15 text-orange-400 border-orange-500/30"
                              : item.ch?.status === "failed"
                              ? "bg-rose-500/15 text-rose-400 border-rose-500/30"
                              : item.ch
                              ? "bg-amber-500/15 text-amber-400 border-amber-500/30"
                              : "bg-zinc-900 text-zinc-500 border-zinc-800"
                          }`}
                          title={item.ch?.reason || item.ch?.provider || "Not dispatched yet"}
                        >
                          {item.label}:{" "}
                          {item.ch?.delivered
                            ? "Sent"
                            : item.ch?.status === "uncertain"
                            ? "Uncertain"
                            : item.ch?.status === "failed"
                            ? "Failed"
                            : item.ch?.status === "in_flight"
                            ? "In-Flight"
                            : item.ch
                            ? "Fallback"
                            : "Pending"}
                        </span>
                      ))}
                    </div>

                    {(() => {
                      const hasUncertainChannel = [
                        o.dispatchStatus?.whatsapp,
                        o.dispatchStatus?.sms,
                        o.dispatchStatus?.email,
                        o.dispatchStatus?.billEmail,
                      ].some((ch) => ch?.status === "uncertain");
                      return (
                        <button
                          type="button"
                          onClick={() => handleMerchantDispatchOrder(o, hasUncertainChannel)}
                          disabled={dispatchingOrderId === o.id}
                          className="px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-amber-400 font-display font-bold text-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50 shrink-0"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${dispatchingOrderId === o.id ? "animate-spin" : ""}`} />
                          <span>
                            {dispatchingOrderId === o.id
                              ? "Dispatching..."
                              : hasUncertainChannel
                              ? "Recover Uncertain & Resend"
                              : "Send / Resend Confirmations & Bill"}
                          </span>
                        </button>
                      );
                    })()}
                  </div>

                  {/* Items in this order with direct Brand Sourcing Trigger */}
                  <div className="pt-4 space-y-2">
                    <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">
                      Ordered Items & Immediate Brand Sourcing Triggers:
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {o.items.map((item, idx) => {
                        const product = products.find((p) => p.id === item.productId);
                        const bName = item.brandName || product?.brandName || "Collaborating Workshop";
                        const bp = brandPartners.find((b) => b.id === (item.brandId || product?.brandId));

                        return (
                          <div
                            key={idx}
                            className="p-3.5 rounded-xl bg-zinc-950/80 border border-zinc-800 flex flex-col justify-between gap-3 text-xs font-mono"
                          >
                            <div className="space-y-1">
                              <span className="font-bold text-white block text-sm">{item.productName}</span>
                              <div className="flex items-center gap-3 text-[11px] text-zinc-300">
                                <span>Size: <strong className="text-amber-400">{item.size}</strong></span>
                                <span>Color: <strong className="text-amber-400">{item.color}</strong></span>
                                <span>Qty: <strong className="text-white">{item.quantity}</strong></span>
                              </div>
                              <div className="pt-1 text-[10px] text-zinc-400">
                                <span>Collaborating Brand: <strong className="text-zinc-200">{bName}</strong></span>
                              </div>
                            </div>

                            {/* 1-Click WhatsApp Sourcing Trigger with Pre-Filled Customer Specs */}
                            <button
                              onClick={() => {
                                if (product) {
                                  handleOpenSourcingModal(product, {
                                    size: item.size,
                                    color: item.color,
                                    qty: item.quantity,
                                    customerName: o.customerName,
                                    orderId: o.id,
                                  });
                                } else {
                                  alert("Product information not found in catalog.");
                                }
                              }}
                              className="w-full py-2 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-display transition-all flex items-center justify-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
                            >
                              <Smartphone className="w-3.5 h-3.5" />
                              <span>Source Size {item.size} ({item.color}) via WhatsApp</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: DAILY REVENUE ANALYSIS */}
      {/* ========================================================================= */}
      {activeTab === "analytics" && (
        <div className="space-y-6 animate-in fade-in duration-200" id="daily-revenue-panel">
          {/* Period Selector & High-Level KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className={`p-5 rounded-3xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <div className="flex items-center justify-between text-zinc-400 mb-2">
                <span className="text-[10px] font-mono uppercase tracking-wider font-bold">Total Gross Revenue</span>
                <DollarSign className="w-4 h-4 text-emerald-400" />
              </div>
              <div className={`text-2xl sm:text-3xl font-black font-mono ${isDark ? "text-white" : "text-zinc-900"}`}>
                {currencySymbol}{totalPeriodRevenue.toLocaleString()}
              </div>
              <p className="text-[10px] text-emerald-400 font-mono mt-1">
                Zero inventory holding outlay
              </p>
            </div>

            <div className={`p-5 rounded-3xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <div className="flex items-center justify-between text-zinc-400 mb-2">
                <span className="text-[10px] font-mono uppercase tracking-wider font-bold">Total Customer Orders</span>
                <ShoppingBag className="w-4 h-4 text-sky-400" />
              </div>
              <div className={`text-2xl sm:text-3xl font-black font-mono ${isDark ? "text-white" : "text-zinc-900"}`}>
                {nonCancelledOrders.length} orders
              </div>
              <p className="text-[10px] text-zinc-400 font-mono mt-1">
                On-demand customer bookings
              </p>
            </div>

            <div className={`p-5 rounded-3xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <div className="flex items-center justify-between text-zinc-400 mb-2">
                <span className="text-[10px] font-mono uppercase tracking-wider font-bold">Average Order Value (AOV)</span>
                <TrendingUp className="w-4 h-4 text-amber-400" />
              </div>
              <div className={`text-2xl sm:text-3xl font-black font-mono ${isDark ? "text-white" : "text-zinc-900"}`}>
                {currencySymbol}{nonCancelledOrders.length > 0 ? Math.round(totalPeriodRevenue / nonCancelledOrders.length).toLocaleString() : "0"}
              </div>
              <p className="text-[10px] text-zinc-400 font-mono mt-1">
                Average cart transaction value
              </p>
            </div>

            <div className={`p-5 rounded-3xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
              <div className="flex items-center justify-between text-zinc-400 mb-2">
                <span className="text-[10px] font-mono uppercase tracking-wider font-bold">Top Revenue Partner</span>
                <Award className="w-4 h-4 text-amber-400" />
              </div>
              <div className="text-xl font-black font-mono text-amber-400 truncate">
                {topBrandWinner?.brandName || "N/A"}
              </div>
              <p className="text-[10px] text-zinc-400 font-mono mt-1">
                Generated {currencySymbol}{topBrandWinner?.revenue.toLocaleString() || 0}
              </p>
            </div>
          </div>

          {/* Daily Revenue Area Chart */}
          <div className={`p-6 rounded-3xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
            <h3 className="font-display font-bold text-lg mb-4 flex items-center justify-between">
              <span className="flex items-center gap-2">
                <TrendingUp className="w-5 h-5 text-amber-400" />
                Day-by-Day Revenue Analysis
              </span>
              <span className="text-xs font-mono text-zinc-400">{dailyBreakdown.length} active business days</span>
            </h3>

            <div className="w-full h-72">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={dailyBreakdown} margin={{ top: 10, right: 15, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="analyticsGradient" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.4}/>
                      <stop offset="95%" stopColor="#f59e0b" stopOpacity={0.0}/>
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={isDark ? "#27272a" : "#e4e4e7"} vertical={false} />
                  <XAxis dataKey="dateKey" stroke="#a1a1aa" fontSize={11} fontFamily="monospace" tickLine={false} axisLine={false} dy={10} />
                  <YAxis stroke="#a1a1aa" fontSize={11} fontFamily="monospace" tickLine={false} axisLine={false} tickFormatter={(val) => `₹${val}`} dx={-5} />
                  <Tooltip
                    content={({ active, payload, label }) => {
                      if (active && payload && payload.length) {
                        const data = payload[0].payload;
                        return (
                          <div className="bg-zinc-950 text-white border border-zinc-800 p-3 rounded-2xl shadow-xl text-xs font-mono space-y-1">
                            <p className="font-bold text-amber-400 border-b border-zinc-800 pb-1">{label}</p>
                            <p className="flex justify-between gap-4">
                              <span>Revenue:</span>
                              <strong>{currencySymbol}{data.revenue.toLocaleString()}</strong>
                            </p>
                            <p className="flex justify-between gap-4">
                              <span>Orders Placed:</span>
                              <span>{data.orderCount}</span>
                            </p>
                            <p className="flex justify-between gap-4">
                              <span>Top Brand:</span>
                              <span className="text-amber-300">{data.topBrand || "Independent"}</span>
                            </p>
                          </div>
                        );
                      }
                      return null;
                    }}
                  />
                  <Area type="monotone" dataKey="revenue" stroke="#f59e0b" strokeWidth={3} fillOpacity={1} fill="url(#analyticsGradient)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Brand Revenue Leaderboard (Which Brand Brings More Revenue) */}
          <div className={`p-6 rounded-3xl border ${isDark ? "bg-zinc-900/80 border-zinc-800" : "bg-white border-zinc-200 shadow-sm"}`}>
            <h3 className="font-display font-bold text-lg mb-4 flex items-center justify-between">
              <span className="flex items-center gap-2">
                <Award className="w-5 h-5 text-amber-400" />
                Collaborating Brand Revenue Ranking (Who Drives the Most Sales)
              </span>
              <span className="text-xs font-mono text-zinc-400">Ranked by Total Gross Sales</span>
            </h3>

            <div className="space-y-3">
              {brandLeaderboard.map((b, idx) => (
                <div
                  key={b.brandId}
                  className={`p-4 rounded-2xl border transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
                    idx === 0
                      ? isDark ? "bg-amber-500/10 border-amber-500/30" : "bg-amber-50 border-amber-200"
                      : isDark ? "bg-zinc-950/60 border-zinc-800" : "bg-zinc-50 border-zinc-200"
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <span className={`w-8 h-8 rounded-xl flex items-center justify-center font-black font-mono text-sm ${
                      idx === 0 ? "bg-amber-400 text-zinc-950 font-black" : "bg-zinc-800 text-zinc-400"
                    }`}>
                      #{idx + 1}
                    </span>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="font-display font-bold text-base text-white">{b.brandName}</h4>
                        {idx === 0 && (
                          <span className="px-2 py-0.5 rounded-full text-[9px] font-mono font-bold bg-amber-400 text-zinc-950">
                            #1 REVENUE DRIVER
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-zinc-400 font-mono mt-0.5">
                        {b.shopName} • {b.location} • {b.articlesCount} designs in catalogue
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-6 font-mono text-right justify-between sm:justify-end">
                    <div>
                      <span className="text-[10px] text-zinc-400 uppercase tracking-wider block">Gross Sales</span>
                      <span className="text-lg font-black text-amber-400">
                        {currencySymbol}{b.revenue.toLocaleString()}
                      </span>
                    </div>

                    <div>
                      <span className="text-[10px] text-zinc-400 uppercase tracking-wider block">Units Sourced</span>
                      <span className="text-sm font-bold text-white">{b.unitsSold} pcs</span>
                    </div>

                    <div className="w-20 hidden md:block">
                      <span className="text-[10px] text-zinc-400 uppercase tracking-wider block">Share</span>
                      <span className="text-sm font-bold text-emerald-400">{b.sharePct}%</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: WHOLESALE & MARGIN PLANNER (CALCULATOR) */}
      {/* ========================================================================= */}
      {activeTab === "calculator" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 animate-in fade-in duration-200" id="financial-calculator-panel">
          <div className="lg:col-span-6 bg-zinc-900 border border-zinc-800 p-6 rounded-3xl shadow-sm space-y-5 text-white">
            <h3 className="font-display font-bold text-lg flex items-center gap-1.5 pb-3 border-b border-zinc-800">
              <Sliders className="w-4 h-4 text-amber-400" />
              On-Demand Sourcing Unit Margin Setup
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-[10px] font-mono uppercase text-zinc-400 font-semibold mb-1">Target Monthly Sourcing Units</label>
                <input
                  type="number"
                  value={localCalc.batchSize}
                  onChange={(e) => setLocalCalc({ ...localCalc, batchSize: Math.max(1, parseInt(e.target.value) || 0) })}
                  className="w-full px-3 py-2 bg-zinc-950 font-mono text-xs text-white border border-zinc-800 focus:border-amber-400 rounded-xl outline-none"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono uppercase text-zinc-400 font-semibold mb-1">Avg. Wholesale Cost / Unit ({currencySymbol})</label>
                <input
                  type="number"
                  value={localCalc.unitWholesaleCost}
                  onChange={(e) => setLocalCalc({ ...localCalc, unitWholesaleCost: Math.max(0, parseFloat(e.target.value) || 0) })}
                  className="w-full px-3 py-2 bg-zinc-950 font-mono text-xs text-white border border-zinc-800 focus:border-amber-400 rounded-xl outline-none"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono uppercase text-zinc-400 font-semibold mb-1">Courier / Delivery Cost ({currencySymbol})</label>
                <input
                  type="number"
                  value={localCalc.shippingCostTotal}
                  onChange={(e) => setLocalCalc({ ...localCalc, shippingCostTotal: Math.max(0, parseFloat(e.target.value) || 0) })}
                  className="w-full px-3 py-2 bg-zinc-950 font-mono text-xs text-white border border-zinc-800 focus:border-amber-400 rounded-xl outline-none"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono uppercase text-zinc-400 font-semibold mb-1">Custom Packaging / Unit ({currencySymbol})</label>
                <input
                  type="number"
                  value={localCalc.packagingCostPerUnit}
                  onChange={(e) => setLocalCalc({ ...localCalc, packagingCostPerUnit: Math.max(0, parseFloat(e.target.value) || 0) })}
                  className="w-full px-3 py-2 bg-zinc-950 font-mono text-xs text-white border border-zinc-800 focus:border-amber-400 rounded-xl outline-none"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-[10px] font-mono uppercase text-zinc-400 font-semibold mb-1">Target Customer Retail Selling Price ({currencySymbol})</label>
                <input
                  type="number"
                  value={localCalc.targetRetailPrice}
                  onChange={(e) => setLocalCalc({ ...localCalc, targetRetailPrice: Math.max(0, parseFloat(e.target.value) || 0) })}
                  className="w-full px-3 py-2 bg-zinc-950 font-mono text-xs text-amber-400 font-bold border border-zinc-800 focus:border-amber-400 rounded-xl outline-none"
                />
              </div>
            </div>

            <button
              onClick={() => {
                onUpdateCalculator(localCalc);
                alert("Financial settings synchronized successfully!");
              }}
              className="w-full py-2.5 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 transition-all flex items-center justify-center gap-2 cursor-pointer font-display"
            >
              <Save className="w-4 h-4" />
              <span>Save Financial Parameters</span>
            </button>
          </div>

          <div className="lg:col-span-6 bg-zinc-900 border border-zinc-800 p-6 rounded-3xl shadow-sm space-y-5 text-white flex flex-col justify-between">
            <div className="space-y-4">
              <h3 className="font-display font-bold text-lg flex items-center gap-1.5 pb-3 border-b border-zinc-800">
                <Percent className="w-4 h-4 text-emerald-400" />
                Unit Economics (Zero Pre-Stock Advantage)
              </h3>

              <div className="grid grid-cols-2 gap-4">
                <div className="p-4 rounded-2xl bg-zinc-950/60 border border-zinc-800">
                  <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Wholesale Sourced Cost</span>
                  <span className="text-2xl font-black font-mono text-white mt-1 block">
                    {currencySymbol}{localCalc.unitWholesaleCost}
                  </span>
                </div>

                <div className="p-4 rounded-2xl bg-zinc-950/60 border border-zinc-800">
                  <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Reseller Profit / Tee</span>
                  <span className="text-2xl font-black font-mono text-emerald-400 mt-1 block">
                    {currencySymbol}{Math.max(0, localCalc.targetRetailPrice - localCalc.unitWholesaleCost - localCalc.packagingCostPerUnit)}
                  </span>
                </div>

                <div className="p-4 rounded-2xl bg-zinc-950/60 border border-zinc-800">
                  <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Profit Margin %</span>
                  <span className="text-2xl font-black font-mono text-amber-400 mt-1 block">
                    {localCalc.targetRetailPrice > 0 
                      ? Math.round(((localCalc.targetRetailPrice - localCalc.unitWholesaleCost) / localCalc.targetRetailPrice) * 100) 
                      : 0}%
                  </span>
                </div>

                <div className="p-4 rounded-2xl bg-zinc-950/60 border border-zinc-800">
                  <span className="text-[10px] font-mono uppercase text-zinc-400 font-bold block">Dead Stock Risk</span>
                  <span className="text-2xl font-black font-mono text-emerald-400 mt-1 block">
                    ₹0 (Zero)
                  </span>
                </div>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs font-mono">
              <span className="block font-bold mb-1">On-Demand Financial Benefit:</span>
              Because goods are only purchased from the brand partner once a customer commits payment, your working capital risk is virtually zero. You keep 100% of your retail margin without warehousing depreciation.
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 5: ORDER HISTORY LEDGER */}
      {/* ========================================================================= */}
      {activeTab === "history" && (
        <div className="animate-in fade-in duration-200">
          <OrderHistory
            orders={orders}
            currencySymbol={currencySymbol}
            theme={theme}
          />
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 6: SETTINGS */}
      {/* ========================================================================= */}
      {activeTab === "settings" && (
        <div className="max-w-2xl mx-auto space-y-6 animate-in fade-in duration-200">
          <div className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-3xl shadow-sm space-y-6 text-white">
            <div>
              <h3 className="font-display font-bold text-xl flex items-center gap-2">
                <Sliders className="w-5 h-5 text-amber-400" />
                Platform Branding &amp; Admin Settings
              </h3>
              <p className="text-xs text-zinc-400 mt-1">
                Configure store title, support WhatsApp number, and administrative preferences.
              </p>
            </div>

            <div className="space-y-4 text-xs font-mono">
              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">Storefront Platform Name</label>
                <input
                  type="text"
                  value={editingBrand}
                  onChange={(e) => setEditingBrand(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 font-display font-bold text-sm"
                />
              </div>

              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">Merchant WhatsApp Contact</label>
                <input
                  type="text"
                  value={editingWhatsApp}
                  onChange={(e) => setEditingWhatsApp(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                />
              </div>
            </div>

            <button
              onClick={() => {
                onUpdateBrandConfig(editingBrand, editingWhatsApp);
              }}
              className="w-full py-3 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 font-display transition-all cursor-pointer shadow-md"
            >
              Save Admin Settings
            </button>
          </div>

          {/* Server-Side Confirmation & Bill Mailer Integration Status (Read-Only, Secrets Configured in .env / Secrets Panel) */}
          <div className="bg-zinc-900 border border-zinc-800 p-6 sm:p-8 rounded-3xl shadow-sm space-y-4 text-white">
            <div>
              <h3 className="font-display font-bold text-lg flex items-center gap-2">
                <Send className="w-5 h-5 text-emerald-400" />
                Automated Order Confirmation &amp; Bill Mailer Status
              </h3>
              <p className="text-xs text-zinc-400 mt-1">
                Post-payment confirmations (WhatsApp, SMS, Email) and Payment Bill emails run through secure server routes configured via environment Secrets.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-mono">
              {[
                {
                  title: "Email & Bill Mailer",
                  state: integrationStatus?.email,
                  hint: "SMTP_HOST / SMTP_USER / SMTP_PASS or RESEND_API_KEY",
                },
                {
                  title: "WhatsApp API",
                  state: integrationStatus?.whatsapp,
                  hint: "WHATSAPP_CLOUD_TOKEN + PHONE_NUMBER_ID or TWILIO_WHATSAPP_FROM",
                },
                {
                  title: "Normal SMS API",
                  state: integrationStatus?.sms,
                  hint: "TWILIO_SMS_FROM or FAST2SMS_API_KEY",
                },
              ].map((ch) => (
                <div key={ch.title} className="p-4 rounded-2xl bg-zinc-950 border border-zinc-800 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-white">{ch.title}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${
                        ch.state?.configured
                          ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                          : "bg-amber-500/15 text-amber-400 border border-amber-500/30"
                      }`}
                    >
                      {ch.state?.configured ? "Active" : "Fallback"}
                    </span>
                  </div>
                  <div className="text-[11px] text-emerald-300">
                    {ch.state ? ch.state.provider : "Checking server..."}
                  </div>
                  <div className="text-[10px] text-zinc-500 leading-snug">
                    Env: {ch.hint}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB: MANUAL CUSTOMER REVIEWS & PROFILE MATCHING                           */}
      {/* ========================================================================= */}
      {activeTab === "reviews" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-in fade-in duration-200" id="merchant-reviews-panel">
          {/* Left: Manual Review Entry Form */}
          <form
            onSubmit={handlePublishReview}
            className="lg:col-span-5 bg-zinc-900 border border-zinc-800 p-6 rounded-3xl shadow-sm space-y-5 text-white h-fit"
          >
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="font-display font-bold text-lg flex items-center gap-2">
                  <MessageSquarePlus className="w-5 h-5 text-amber-400" />
                  {editingReviewId ? "Edit Customer Review" : "Add Customer Review"}
                </h3>
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  Match a registered customer profile or enter reviewer details manually.
                </p>
              </div>
              {editingReviewId && (
                <button
                  type="button"
                  onClick={resetReviewForm}
                  className="text-xs font-mono text-zinc-400 hover:text-white underline cursor-pointer"
                >
                  Cancel Edit
                </button>
              )}
            </div>

            {/* Customer Profile Lookup & Quick Pick */}
            <div className="p-4 rounded-2xl bg-zinc-950/80 border border-zinc-800 space-y-3 text-xs font-mono">
              <div className="flex items-center justify-between">
                <label className="uppercase text-amber-400 font-bold flex items-center gap-1.5">
                  <UserCheck className="w-3.5 h-3.5" />
                  Customer Profile Match
                </label>
                <span className="text-[10px] text-zinc-500">
                  {registeredUsers.length} registered {registeredUsers.length === 1 ? "profile" : "profiles"}
                </span>
              </div>

              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-zinc-500" />
                <input
                  type="text"
                  value={reviewProfileLookup}
                  onChange={(e) => {
                    const val = e.target.value;
                    setReviewProfileLookup(val);
                    if (val.includes("@")) setReviewEmail(val);
                  }}
                  placeholder="Enter customer email, phone, or name..."
                  className="w-full pl-9 pr-3 py-2 bg-zinc-900 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 text-xs"
                  id="review-profile-lookup-input"
                />
              </div>

              {registeredUsers.length > 0 && (
                <div className="space-y-1.5">
                  <span className="text-[10px] text-zinc-500 block">Quick-select registered shopper:</span>
                  <div className="flex flex-wrap gap-1.5">
                    {registeredUsers.slice(0, 6).map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() => handleSelectProfileForReview(u)}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-[10px] border transition-all cursor-pointer ${
                          matchedCustomerProfile?.id === u.id
                            ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300 font-bold"
                            : "bg-zinc-900 border-zinc-800 text-zinc-300 hover:border-zinc-700"
                        }`}
                      >
                        <User className="w-3 h-3 text-emerald-400" />
                        <span>{u.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Live Profile Match Preview */}
              {matchedCustomerProfile ? (
                <div
                  className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center gap-3"
                  id="matched-customer-profile-preview"
                >
                  {matchedCustomerProfile.avatarUrl ? (
                    <img
                      src={matchedCustomerProfile.avatarUrl}
                      alt={matchedCustomerProfile.name}
                      className="w-11 h-11 rounded-full object-cover border-2 border-emerald-400 shrink-0"
                    />
                  ) : (
                    <div className="w-11 h-11 rounded-full bg-emerald-500/20 border border-emerald-400 flex items-center justify-center font-bold text-emerald-300 shrink-0">
                      {matchedCustomerProfile.name.charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-display font-bold text-xs text-white truncate">
                        {matchedCustomerProfile.name}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500 text-zinc-950 text-[9px] font-black uppercase">
                        Profile Matched
                      </span>
                    </div>
                    <p className="text-[10px] text-emerald-300 truncate">
                      {matchedCustomerProfile.email} &bull; {matchedCustomerProfile.phone}
                    </p>
                    <p className="text-[10px] text-zinc-400">
                      Member since {matchedCustomerProfile.createdAt} &bull; Profile will display on storefront
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-[10px] text-zinc-500">
                  No registered profile matched yet. If this customer has created a profile, enter their email, phone, or exact name to display it automatically.
                </p>
              )}
            </div>

            {/* Reviewer Info Fields */}
            <div className="space-y-3 text-xs font-mono">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Reviewer Name *</label>
                  <input
                    type="text"
                    required
                    value={matchedCustomerProfile ? matchedCustomerProfile.name : reviewName}
                    onChange={(e) => setReviewName(e.target.value)}
                    readOnly={Boolean(matchedCustomerProfile)}
                    placeholder="Customer full name"
                    className={`w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 ${
                      matchedCustomerProfile ? "opacity-80 cursor-not-allowed" : ""
                    }`}
                    id="review-name-input"
                  />
                </div>
                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Role / Label (Optional)</label>
                  <input
                    type="text"
                    value={reviewRoleOrCompany}
                    onChange={(e) => setReviewRoleOrCompany(e.target.value)}
                    placeholder="e.g. Verified Buyer"
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                    id="review-role-input"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Customer Email (Optional)</label>
                  <input
                    type="email"
                    value={matchedCustomerProfile ? matchedCustomerProfile.email : reviewEmail}
                    onChange={(e) => setReviewEmail(e.target.value)}
                    readOnly={Boolean(matchedCustomerProfile)}
                    placeholder="Links profile if registered"
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                    id="review-email-input"
                  />
                </div>
                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Customer Phone (Optional)</label>
                  <input
                    type="text"
                    value={matchedCustomerProfile ? matchedCustomerProfile.phone : reviewPhone}
                    onChange={(e) => setReviewPhone(e.target.value)}
                    readOnly={Boolean(matchedCustomerProfile)}
                    placeholder="+91 ..."
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                    id="review-phone-input"
                  />
                </div>
              </div>

              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">Reviewed Article (Optional)</label>
                <select
                  value={reviewProductId}
                  onChange={(e) => setReviewProductId(e.target.value)}
                  className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 cursor-pointer"
                  id="review-product-select"
                >
                  <option value="">General Storefront Review</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({currencySymbol}{p.price})
                    </option>
                  ))}
                </select>
              </div>

              {/* Star Rating */}
              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">Star Rating</label>
                <div className="flex items-center gap-2">
                  {[1, 2, 3, 4, 5].map((num) => (
                    <button
                      key={num}
                      type="button"
                      onClick={() => setReviewRating(num)}
                      className={`p-2 rounded-xl border transition-all cursor-pointer ${
                        num <= reviewRating
                          ? "bg-amber-500/15 border-amber-500/40 text-amber-400"
                          : "bg-zinc-950 border-zinc-800 text-zinc-600"
                      }`}
                      id={`review-star-btn-${num}`}
                    >
                      <Star className={`w-4 h-4 ${num <= reviewRating ? "fill-amber-400" : ""}`} />
                    </button>
                  ))}
                  <span className="text-xs text-amber-400 font-bold ml-1">{reviewRating} / 5</span>
                </div>
              </div>

              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">Review Headline *</label>
                <input
                  type="text"
                  required
                  value={reviewHighlight}
                  onChange={(e) => setReviewHighlight(e.target.value)}
                  placeholder="Short highlight quote..."
                  className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                  id="review-highlight-input"
                />
              </div>

              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">Review Content *</label>
                <textarea
                  rows={3}
                  required
                  value={reviewContent}
                  onChange={(e) => setReviewContent(e.target.value)}
                  placeholder="Write the customer's review..."
                  className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                  id="review-content-input"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={isSavingReview}
              className="w-full py-3 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 font-display transition-all flex items-center justify-center gap-2 cursor-pointer shadow-md disabled:opacity-50"
              id="publish-review-btn"
            >
              <Save className="w-4 h-4" />
              <span>{isSavingReview ? "Saving to PostgreSQL..." : editingReviewId ? "Update Review" : "Publish Review to Storefront"}</span>
            </button>
          </form>

          {/* Right: Published Reviews List */}
          <div className="lg:col-span-7 bg-zinc-900 border border-zinc-800 p-6 rounded-3xl shadow-sm space-y-4 text-white">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <div>
                <h3 className="font-display font-bold text-lg">
                  Published Storefront Reviews ({reviews.length})
                </h3>
                <p className="text-[11px] text-zinc-400">
                  Reviews appear live on the storefront. Matched users automatically show their profile.
                </p>
              </div>
            </div>

            {reviews.length === 0 ? (
              <div className="py-14 px-6 rounded-2xl bg-zinc-950/60 border border-dashed border-zinc-800 text-center space-y-2">
                <Star className="w-8 h-8 text-zinc-600 mx-auto" />
                <p className="text-sm font-display font-bold text-zinc-300">No reviews published yet</p>
                <p className="text-xs text-zinc-500 max-w-sm mx-auto">
                  All fake reviews have been removed. Use the form on the left to add a genuine review manually.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {reviews.map((rev) => {
                  const linkedProfile = registeredUsers.find(
                    (u) =>
                      u.id === rev.matchedUserId ||
                      (rev.reviewerEmail && u.email?.toLowerCase() === rev.reviewerEmail.toLowerCase()) ||
                      (rev.reviewerPhone && normalizePhone(u.phone || "").endsWith(normalizePhone(rev.reviewerPhone).slice(-10))) ||
                      u.name.toLowerCase() === rev.reviewerName.toLowerCase()
                  );

                  return (
                    <div
                      key={rev.id}
                      className="p-4 rounded-2xl bg-zinc-950/70 border border-zinc-800 space-y-3"
                      id={`merchant-review-item-${rev.id}`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          {linkedProfile?.avatarUrl || rev.reviewerAvatar ? (
                            <img
                              src={linkedProfile?.avatarUrl || rev.reviewerAvatar}
                              alt={linkedProfile?.name || rev.reviewerName}
                              className="w-10 h-10 rounded-full object-cover border border-emerald-500/50 shrink-0"
                            />
                          ) : (
                            <div className="w-10 h-10 rounded-full bg-zinc-800 border border-zinc-700 flex items-center justify-center font-bold text-sm text-zinc-300 shrink-0">
                              {rev.reviewerName.charAt(0).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h4 className="font-display font-bold text-sm text-white truncate">
                                {linkedProfile?.name || rev.reviewerName}
                              </h4>
                              {linkedProfile ? (
                                <span className="px-2 py-0.5 rounded-full text-[9px] font-mono font-bold uppercase bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                                  Profile Linked
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-full text-[9px] font-mono uppercase bg-zinc-800 text-zinc-400">
                                  Manual Entry
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] font-mono text-zinc-400 truncate">
                              {linkedProfile
                                ? `${linkedProfile.email} • Joined ${linkedProfile.createdAt}`
                                : rev.roleOrCompany || rev.reviewerEmail || "Guest Reviewer"}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingReviewId(rev.id);
                              setReviewProfileLookup(rev.reviewerEmail || rev.reviewerPhone || rev.reviewerName);
                              setReviewName(rev.reviewerName);
                              setReviewEmail(rev.reviewerEmail || "");
                              setReviewPhone(rev.reviewerPhone || "");
                              setReviewRoleOrCompany(rev.roleOrCompany || "");
                              setReviewProductId(rev.productId || "");
                              setReviewRating(rev.rating);
                              setReviewHighlight(rev.highlight);
                              setReviewContent(rev.content);
                            }}
                            className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-amber-400 transition-colors cursor-pointer"
                            title="Edit Review"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (window.confirm("Delete this review from the storefront?")) {
                                onDeleteReview(rev.id);
                              }
                            }}
                            className="p-2 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-rose-400 transition-colors cursor-pointer"
                            title="Delete Review"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <div className="flex gap-0.5 text-amber-400">
                            {[...Array(Math.min(5, Math.max(1, rev.rating)))].map((_, i) => (
                              <Star key={i} className="w-3.5 h-3.5 fill-amber-400" />
                            ))}
                          </div>
                          {rev.productName && (
                            <span className="text-[10px] font-mono text-zinc-400 bg-zinc-900 px-2 py-0.5 rounded border border-zinc-800">
                              {rev.productName}
                            </span>
                          )}
                        </div>
                        <p className="font-display font-bold text-xs text-zinc-100">
                          &ldquo;{rev.highlight}&rdquo;
                        </p>
                        <p className="text-xs text-zinc-400 leading-relaxed">{rev.content}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: ON-DEMAND SOURCING WHATSAPP / ORDER GENERATOR */}
      {/* ========================================================================= */}
      {isSourcingModalOpen && sourcingTargetProduct && sourcingTargetBrand && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-zinc-900 border border-zinc-800 w-full max-w-xl rounded-3xl p-6 sm:p-8 space-y-6 text-white shadow-2xl relative max-h-[90vh] overflow-y-auto">
            <button
              onClick={() => setIsSourcingModalOpen(false)}
              className="absolute top-5 right-5 p-2 rounded-xl text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              <XCircle className="w-5 h-5" />
            </button>

            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 mb-2">
                <Truck className="w-3.5 h-3.5" /> Instant On-Demand Brand Sourcing
              </div>
              <h3 className="font-display font-bold text-xl sm:text-2xl">
                Source Article from {sourcingTargetBrand.name}
              </h3>
              <p className="text-xs text-zinc-400 font-mono mt-0.5">
                Contact the workshop manager on WhatsApp with the customer's exact size & color to initiate production/dispatch.
              </p>
            </div>

            <div className="space-y-4 text-xs font-mono">
              {/* Product Info Display with Dynamic Color Image */}
              <div className="p-3.5 rounded-2xl bg-zinc-950 border border-zinc-800 flex items-center gap-3">
                <img
                  src={getProductColorImage(sourcingTargetProduct, sourcingSelectedColor) || sourcingTargetProduct.images[0]}
                  alt={`${sourcingTargetProduct.name} in ${sourcingSelectedColor}`}
                  className="w-14 h-14 rounded-xl object-cover bg-zinc-800 shrink-0 border border-zinc-700 transition-all duration-300"
                />
                <div className="space-y-0.5 flex-1">
                  <span className="font-bold text-white block text-sm">{sourcingTargetProduct.name}</span>
                  <span className="text-[10px] text-zinc-400">SKU: {sourcingTargetProduct.sku || "N/A"} • Category: {sourcingTargetProduct.category}</span>
                  {sourcingSelectedColor && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-amber-400 font-bold bg-amber-500/10 px-2 py-0.5 rounded-md mt-0.5">
                      Selected Colour: {sourcingSelectedColor}
                    </span>
                  )}
                </div>
              </div>

              {/* Sourcing Specifications */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Ordered Size</label>
                  <select
                    value={sourcingSelectedSize}
                    onChange={(e) => setSourcingSelectedSize(e.target.value)}
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-amber-400 font-bold outline-none cursor-pointer"
                  >
                    {sourcingTargetProduct.sizes.map((sz) => (
                      <option key={sz} value={sz}>{sz}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Ordered Color (Click to Switch)</label>
                  <select
                    value={sourcingSelectedColor}
                    onChange={(e) => setSourcingSelectedColor(e.target.value)}
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white font-bold outline-none cursor-pointer mb-2"
                  >
                    {sourcingTargetProduct.colors.map((c) => (
                      <option key={c.name} value={c.name}>{c.name}</option>
                    ))}
                  </select>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {sourcingTargetProduct.colors.map((c) => {
                      const isSelected = sourcingSelectedColor.toLowerCase() === c.name.toLowerCase();
                      return (
                        <button
                          key={c.name}
                          type="button"
                          onClick={() => setSourcingSelectedColor(c.name)}
                          className={`flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10px] font-mono transition-all cursor-pointer ${
                            isSelected
                              ? "bg-amber-400 text-zinc-950 font-bold shadow-sm"
                              : "bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-white"
                          }`}
                        >
                          <span className="w-2 h-2 rounded-full border border-white/20" style={{ backgroundColor: c.hex }} />
                          <span>{c.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Quantity Needed</label>
                  <input
                    type="number"
                    min="1"
                    value={sourcingQuantity}
                    onChange={(e) => setSourcingQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white font-bold outline-none"
                  />
                </div>

                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Wholesale Amount Due</label>
                  <div className="px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-emerald-400 font-black text-sm">
                    {currencySymbol}{(sourcingTargetProduct.basePrice * sourcingQuantity).toLocaleString()}
                  </div>
                </div>
              </div>

              {/* Workshop Contact Banner */}
              <div className="p-3.5 rounded-2xl bg-zinc-950/80 border border-zinc-800 text-[11px] space-y-1">
                <p className="flex justify-between">
                  <span className="text-zinc-400">Workshop Contact:</span>
                  <strong className="text-white">{sourcingTargetBrand.contactPerson} ({sourcingTargetBrand.whatsapp})</strong>
                </p>
                <p className="flex justify-between">
                  <span className="text-zinc-400">Workshop Location:</span>
                  <span>{sourcingTargetBrand.location}</span>
                </p>
                <p className="flex justify-between">
                  <span className="text-zinc-400">Standard Handover Time:</span>
                  <strong className="text-amber-400">{sourcingTargetBrand.leadTimeDays || 2} business days</strong>
                </p>
              </div>

              {/* Message Preview */}
              <div>
                <label className="block uppercase text-zinc-400 font-bold mb-1">WhatsApp Message Preview</label>
                <div className="p-3 bg-zinc-950 border border-zinc-800 rounded-xl text-[10px] text-zinc-300 font-mono whitespace-pre-wrap max-h-36 overflow-y-auto">
                  {generateSourcingWhatsAppText()}
                </div>
              </div>
            </div>

            <div className="pt-2 flex flex-col sm:flex-row items-center gap-3">
              <button
                onClick={handleCopySourcingText}
                className="w-full sm:w-1/2 py-2.5 rounded-xl text-xs font-bold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 transition-all flex items-center justify-center gap-2 cursor-pointer"
              >
                {copiedSourcingText ? <CheckCheck className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                <span>{copiedSourcingText ? "Copied Sourcing Memo!" : "Copy Sourcing Memo"}</span>
              </button>

              <button
                onClick={handleSendSourcingWhatsApp}
                className="w-full sm:w-1/2 py-2.5 rounded-xl text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-display transition-all flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-emerald-500/20 active:scale-95"
              >
                <Smartphone className="w-4 h-4" />
                <span>Send WhatsApp to Brand Owner</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: UNIFIED ADD / EDIT ARTICLE & BRAND CATALOGUE MODAL */}
      {/* ========================================================================= */}
      {isCatalogueModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <form
            onSubmit={handleSaveCatalogueProduct}
            className="bg-zinc-900 border border-zinc-800 w-full max-w-2xl rounded-3xl p-6 sm:p-8 space-y-6 text-white shadow-2xl relative max-h-[90vh] overflow-y-auto"
          >
            <button
              type="button"
              onClick={() => setIsCatalogueModalOpen(false)}
              className="absolute top-5 right-5 p-2 rounded-xl text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              <XCircle className="w-5 h-5" />
            </button>

            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono font-bold uppercase tracking-wider bg-amber-500/10 text-amber-400 border border-amber-500/20 mb-2">
                <Package className="w-3.5 h-3.5" /> Unified Brand & Product Catalogue
              </div>
              <h3 className="font-display font-bold text-xl sm:text-2xl">
                {editingProduct ? "Edit Article & Collaborating Brand" : "Create New Article in Catalogue"}
              </h3>
              <p className="text-xs text-zinc-400 font-mono mt-0.5">
                Configure article styling, available sizes & colors, along with collaborating shop contact details for on-demand sourcing.
              </p>
            </div>

            <div className="space-y-5 text-xs font-mono">
              {/* SECTION 1: COLLABORATING BRAND / SHOP DETAILS */}
              <div className="p-4 rounded-2xl bg-zinc-950/80 border border-zinc-800 space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-zinc-800/80">
                  <span className="font-display font-bold text-sm text-amber-400 flex items-center gap-1.5">
                    <Store className="w-4 h-4" />
                    Collaborating Shop / Brand Information
                  </span>

                  {/* Toggle between existing brand and new brand */}
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setFormIsNewBrand(false)}
                      className={`px-2.5 py-1 text-[11px] rounded-lg transition-all cursor-pointer ${
                        !formIsNewBrand ? "bg-amber-400 text-zinc-950 font-bold" : "text-zinc-400 hover:text-white"
                      }`}
                    >
                      Existing Partner
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormIsNewBrand(true)}
                      className={`px-2.5 py-1 text-[11px] rounded-lg transition-all cursor-pointer ${
                        formIsNewBrand ? "bg-amber-400 text-zinc-950 font-bold" : "text-zinc-400 hover:text-white"
                      }`}
                    >
                      + New Brand / Shop
                    </button>
                  </div>
                </div>

                {!formIsNewBrand ? (
                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">Select Partner Brand / Workshop</label>
                    <select
                      value={formSelectedBrandId}
                      onChange={(e) => {
                        setFormSelectedBrandId(e.target.value);
                        const match = brandPartners.find((b) => b.id === e.target.value);
                        if (match) {
                          setFormBrandName(match.name);
                          setFormBrandShopName(match.shopName || match.name);
                          setFormBrandContact(match.contactPerson);
                          setFormBrandPhone(match.phone);
                          setFormBrandWhatsapp(match.whatsapp);
                          setFormBrandEmail(match.email);
                          setFormBrandLocation(match.location);
                          setFormBrandLeadTime(match.leadTimeDays || 2);
                        }
                      }}
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 cursor-pointer"
                    >
                      {brandPartners.map((bp) => (
                        <option key={bp.id} value={bp.id}>
                          {bp.name} ({bp.shopName}) — Contact: {bp.contactPerson} ({bp.location})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block uppercase text-zinc-400 font-bold mb-1">Brand Name *</label>
                        <input
                          type="text"
                          required={formIsNewBrand}
                          value={formBrandName}
                          onChange={(e) => setFormBrandName(e.target.value)}
                          placeholder="e.g. Kult Streetwear"
                          className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                        />
                      </div>
                      <div>
                        <label className="block uppercase text-zinc-400 font-bold mb-1">Shop / Workshop Hub Name</label>
                        <input
                          type="text"
                          value={formBrandShopName}
                          onChange={(e) => setFormBrandShopName(e.target.value)}
                          placeholder="e.g. Bandra Workshop"
                          className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block uppercase text-zinc-400 font-bold mb-1">Contact Person (Owner) *</label>
                        <input
                          type="text"
                          required={formIsNewBrand}
                          value={formBrandContact}
                          onChange={(e) => setFormBrandContact(e.target.value)}
                          placeholder="e.g. Arjun Singhania"
                          className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                        />
                      </div>
                      <div>
                        <label className="block uppercase text-zinc-400 font-bold mb-1">Workshop Location / City *</label>
                        <input
                          type="text"
                          required={formIsNewBrand}
                          value={formBrandLocation}
                          onChange={(e) => setFormBrandLocation(e.target.value)}
                          placeholder="e.g. Bandra West, Mumbai"
                          className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block uppercase text-zinc-400 font-bold mb-1">WhatsApp for On-Demand Sourcing *</label>
                        <input
                          type="text"
                          required={formIsNewBrand}
                          value={formBrandWhatsapp}
                          onChange={(e) => setFormBrandWhatsapp(e.target.value)}
                          placeholder="+91 98201 12345"
                          className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-emerald-400 font-bold outline-none focus:border-amber-400"
                        />
                      </div>
                      <div>
                        <label className="block uppercase text-zinc-400 font-bold mb-1">Sourcing Lead Time (Days)</label>
                        <input
                          type="number"
                          min="1"
                          value={formBrandLeadTime}
                          onChange={(e) => setFormBrandLeadTime(parseInt(e.target.value) || 2)}
                          className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* SECTION 2: ARTICLE CORE DETAILS */}
              <div className="space-y-3">
                <span className="font-display font-bold text-sm text-white flex items-center gap-1.5 pb-2 border-b border-zinc-800">
                  <Tag className="w-4 h-4 text-amber-400" />
                  Article Specifications
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">Article Title *</label>
                    <input
                      type="text"
                      required
                      value={formArtName}
                      onChange={(e) => setFormArtName(e.target.value)}
                      placeholder="e.g. Heavyweight Acid Wash Tee"
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                    />
                  </div>

                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">Collection *</label>
                    <div className="grid grid-cols-2 gap-1.5 p-1 bg-zinc-950 border border-zinc-800 rounded-xl">
                      <button
                        type="button"
                        onClick={() => {
                          setFormArtCollection("men");
                          if (!MEN_CATEGORIES.includes(formArtCategory)) {
                            setFormArtCategory(MEN_CATEGORIES[0]);
                          }
                        }}
                        className={`py-1.5 rounded-lg text-xs font-mono font-bold cursor-pointer transition-all ${
                          formArtCollection === "men"
                            ? "bg-sky-500 text-zinc-950"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        Men&apos;s
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setFormArtCollection("women");
                          if (!WOMEN_CATEGORIES.includes(formArtCategory)) {
                            setFormArtCategory(WOMEN_CATEGORIES[0]);
                          }
                        }}
                        className={`py-1.5 rounded-lg text-xs font-mono font-bold cursor-pointer transition-all ${
                          formArtCollection === "women"
                            ? "bg-rose-500 text-white"
                            : "text-zinc-400 hover:text-white"
                        }`}
                      >
                        Women&apos;s
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">Category</label>
                    <select
                      value={formArtCategory}
                      onChange={(e) => setFormArtCategory(e.target.value)}
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 cursor-pointer"
                    >
                      {(formArtCollection === "women" ? WOMEN_CATEGORIES : MEN_CATEGORIES).map((cat) => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">Article SKU</label>
                    <input
                      type="text"
                      value={formArtSku}
                      onChange={(e) => setFormArtSku(e.target.value)}
                      placeholder="e.g. ACS-ACID-280"
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                    />
                  </div>

                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">Photo 1: Front View URL *</label>
                    <input
                      type="text"
                      value={formArtImage}
                      onChange={(e) => setFormArtImage(e.target.value)}
                      placeholder="https://... or /assets/images/..."
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                    />
                  </div>
                </div>

                {/* Photo 2: Back Print Image URL + Dual Preview */}
                <div className="space-y-2.5 p-3 rounded-xl bg-zinc-900/60 border border-zinc-800">
                  <div>
                    <label className="block uppercase text-zinc-300 font-bold mb-1">
                      Photo 2: Back Print Image URL <span className="text-emerald-400 font-normal normal-case">(Optional — enables Front / Back Print toggle on Drop Shoulder, Oversized &amp; Polo Tees)</span>
                    </label>
                    <input
                      type="text"
                      value={formArtBackImage}
                      onChange={(e) => setFormArtBackImage(e.target.value)}
                      placeholder="https://... or /assets/images/... (back graphic print photo)"
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-emerald-400"
                    />
                  </div>

                  <div className="flex items-center gap-3 pt-1">
                    <div className="flex items-center gap-2 p-2 rounded-lg bg-zinc-950 border border-zinc-800">
                      <img
                        src={formArtImage || "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?q=80&w=800"}
                        alt="Front view preview"
                        className="w-10 h-12 rounded object-cover border border-zinc-700"
                        referrerPolicy="no-referrer"
                      />
                      <span className="text-[10px] font-mono text-zinc-300">Photo 1: Front</span>
                    </div>
                    {formArtBackImage.trim() ? (
                      <div className="flex items-center gap-2 p-2 rounded-lg bg-zinc-950 border border-emerald-500/40">
                        <img
                          src={formArtBackImage.trim()}
                          alt="Back print preview"
                          className="w-10 h-12 rounded object-cover border border-emerald-500/40"
                          referrerPolicy="no-referrer"
                        />
                        <span className="text-[10px] font-mono text-emerald-400 font-bold">Photo 2: Back Print</span>
                      </div>
                    ) : (
                      <span className="text-[10px] font-mono text-zinc-500">
                        Add a Photo 2 URL above to showcase a back print on the storefront card &amp; AI Stylist.
                      </span>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block uppercase text-zinc-400 font-bold mb-1">Fabric & Sizing Description *</label>
                  <textarea
                    rows={2}
                    required
                    value={formArtDesc}
                    onChange={(e) => setFormArtDesc(e.target.value)}
                    placeholder="280GSM heavy combed cotton, acid-wash finish, double-needle collar ribbing..."
                    className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400"
                  />
                </div>
              </div>

              {/* SECTION 3: SIZES AVAILABLE */}
              <div className="p-4 rounded-2xl bg-zinc-950/80 border border-zinc-800 space-y-3">
                <span className="font-display font-bold text-sm text-white flex items-center gap-1.5">
                  <CheckSquare className="w-4 h-4 text-amber-400" />
                  Sizes Available for Sourcing from Brand
                </span>

                <div className="flex flex-wrap gap-2">
                  {STANDARD_SIZES.map((sz) => {
                    const isSelected = formSelectedSizes.includes(sz);
                    return (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => handleToggleSize(sz)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-mono font-bold transition-all cursor-pointer ${
                          isSelected
                            ? "bg-amber-400 text-zinc-950 shadow-sm"
                            : "bg-zinc-900 text-zinc-400 hover:text-white border border-zinc-800"
                        }`}
                      >
                        {sz}
                      </button>
                    );
                  })}
                </div>

                {/* Add Custom Size Input */}
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="text"
                    value={customSizeInput}
                    onChange={(e) => setCustomSizeInput(e.target.value)}
                    placeholder="Add custom size (e.g. 4XL)"
                    className="px-3 py-1.5 bg-zinc-950 border border-zinc-800 rounded-xl text-xs font-mono text-white outline-none focus:border-amber-400 w-48"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomSize}
                    className="px-3 py-1.5 rounded-xl text-xs font-bold bg-zinc-800 hover:bg-zinc-700 text-white cursor-pointer"
                  >
                    + Add Size
                  </button>
                </div>
              </div>

              {/* SECTION 4: COLORS AVAILABLE */}
              <div className="p-4 rounded-2xl bg-zinc-950/80 border border-zinc-800 space-y-3">
                <span className="font-display font-bold text-sm text-white flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  Colors Available for Sourcing
                </span>

                {/* Existing configured colors list */}
                <div className="flex flex-wrap gap-2">
                  {formColors.map((c) => (
                    <span
                      key={c.name}
                      className="inline-flex items-center gap-2 px-2.5 py-1 rounded-xl text-xs font-mono bg-zinc-900 border border-zinc-800 text-zinc-200"
                    >
                      <span
                        className="w-3 h-3 rounded-full border border-white/20 shrink-0"
                        style={{ backgroundColor: c.hex }}
                      />
                      <span>{c.name}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveColor(c.name)}
                        className="text-zinc-500 hover:text-red-400 cursor-pointer ml-1"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>

                {/* Add New Color Row */}
                <div className="flex items-center gap-2 pt-2 flex-wrap">
                  <input
                    type="text"
                    value={newColorName}
                    onChange={(e) => setNewColorName(e.target.value)}
                    placeholder="Color Name (e.g. Mineral Grey)"
                    className="px-3 py-1.5 bg-zinc-950 border border-zinc-800 rounded-xl text-xs font-mono text-white outline-none focus:border-amber-400 w-44"
                  />
                  <input
                    type="color"
                    value={newColorHex}
                    onChange={(e) => setNewColorHex(e.target.value)}
                    className="w-9 h-9 rounded-xl bg-zinc-950 border border-zinc-800 cursor-pointer p-0.5"
                    title="Choose Color Swatch"
                  />
                  <button
                    type="button"
                    onClick={handleAddColor}
                    className="px-3 py-1.5 rounded-xl text-xs font-bold bg-zinc-800 hover:bg-zinc-700 text-white cursor-pointer"
                  >
                    + Add Color
                  </button>
                </div>
              </div>

              {/* SECTION 5: COMMERCIALS & ON-DEMAND MARGIN */}
              <div className="p-4 rounded-2xl bg-zinc-950/80 border border-zinc-800 space-y-3">
                <span className="font-display font-bold text-sm text-white flex items-center gap-1.5">
                  <DollarSign className="w-4 h-4 text-emerald-400" />
                  Wholesale Sourcing & Customer Retail Price
                </span>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">
                      Wholesale Cost from Brand ({currencySymbol}) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      required
                      value={formArtBasePrice}
                      onChange={(e) => setFormArtBasePrice(parseFloat(e.target.value) || 0)}
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 font-bold"
                    />
                    <span className="text-[10px] text-zinc-400 mt-1 block">Cost paid to brand owner</span>
                  </div>

                  <div>
                    <label className="block uppercase text-zinc-400 font-bold mb-1">
                      Customer Retail Selling Price ({currencySymbol}) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      required
                      value={formArtPrice}
                      onChange={(e) => setFormArtPrice(parseFloat(e.target.value) || 0)}
                      className="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-amber-400 outline-none focus:border-amber-400 font-bold text-sm"
                    />
                    <span className="text-[10px] text-emerald-400 mt-1 block">
                      Net Profit: {currencySymbol}{Math.max(0, formArtPrice - formArtBasePrice)} ({formArtPrice > 0 ? Math.round(((formArtPrice - formArtBasePrice) / formArtPrice) * 100) : 0}% margin)
                    </span>
                  </div>
                </div>

                {/* Inventory Quantity (Set on Create; Preserved on Detail Edit) */}
                {!editingProduct ? (
                  <div className="pt-2 border-t border-zinc-800/80">
                    <label className="block uppercase text-zinc-400 font-bold mb-1">
                      Initial Stock Quantity *
                    </label>
                    <input
                      id="modal-article-stock-input"
                      type="number"
                      min={0}
                      step={1}
                      required
                      value={formArtStockCount}
                      onChange={(e) => setFormArtStockCount(e.target.value)}
                      placeholder="e.g. 25"
                      className="w-full sm:w-48 px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-xl text-white outline-none focus:border-amber-400 font-bold text-sm"
                    />
                    <span className="text-[10px] text-zinc-400 mt-1 block">
                      Enter a non-negative whole number. Setting 0 creates the article as Out of Stock.
                    </span>
                  </div>
                ) : (
                  <div className="pt-2 border-t border-zinc-800/80 flex items-center justify-between gap-3 p-3 rounded-xl bg-zinc-900/70 border border-zinc-800">
                    <div>
                      <span className="text-[10px] uppercase text-zinc-400 font-bold block">
                        Current Stock Preserved
                      </span>
                      <span className="text-xs text-zinc-200 font-bold">
                        {editingProduct.stockCount} unit{editingProduct.stockCount === 1 ? "" : "s"} &bull;{" "}
                        {editingProduct.isAvailable && editingProduct.stockCount > 0 ? "Available" : "Out of Stock"}
                      </span>
                    </div>
                    <span className="text-[10px] text-zinc-400 text-right max-w-[220px]">
                      Editing product details preserves inventory. Use the product card stock controls to restock or mark out of stock.
                    </span>
                  </div>
                )}

                {/* Hero Slideshow Showcase Toggle */}
                <div className="pt-2">
                  <label className="flex items-start gap-3 p-3.5 rounded-2xl bg-zinc-950/80 border border-zinc-800 hover:border-amber-400/50 transition-colors cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formIsFeatured}
                      onChange={(e) => setFormIsFeatured(e.target.checked)}
                      className="w-4 h-4 mt-0.5 rounded text-amber-400 focus:ring-amber-400 bg-zinc-900 border-zinc-700 cursor-pointer"
                    />
                    <div>
                      <span className="font-bold text-xs text-white flex items-center gap-1.5">
                        <Flame className="w-3.5 h-3.5 text-amber-400 fill-amber-400" />
                        Feature in Storefront Hero Slideshow (Trending &amp; Latest Collection)
                      </span>
                      <span className="text-[11px] text-zinc-400 block font-normal mt-0.5">
                        This article will automatically rotate in the prominent slideshow on the Storefront. When shoppers click the slide, it opens this article's detail modal.
                      </span>
                    </div>
                  </label>
                </div>
              </div>
            </div>

            {catalogueFormError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs font-mono"
              >
                {catalogueFormError}
              </div>
            )}

            <div className="pt-3 flex justify-end gap-3 border-t border-zinc-800">
              <button
                type="button"
                disabled={isSavingCatalogue}
                onClick={() => setIsCatalogueModalOpen(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-zinc-400 hover:text-white cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingCatalogue}
                className="px-6 py-2.5 rounded-xl text-xs font-bold bg-amber-400 hover:bg-amber-300 text-zinc-950 font-display transition-all cursor-pointer shadow-md active:scale-95 disabled:opacity-50"
              >
                {isSavingCatalogue
                  ? "Saving..."
                  : editingProduct
                  ? "Save Changes"
                  : "Publish to Storefront"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
