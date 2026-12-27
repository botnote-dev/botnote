import {
  ArrowLeft,
  ArrowRight,
  ArrowRightToLine,
  Ban,
  Book,
  Bot,
  Brain,
  Briefcase,
  CalendarDays,
  Check,
  Checkbox,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CloudCheck,
  CloudUpload,
  Code,
  Copy,
  CornerLeftUp,
  Cube,
  FileText,
  Flame,
  Folder,
  Funnel,
  Hash,
  Heart,
  Hexagon,
  History,
  Inbox,
  InboxArrowDown,
  Info,
  Kanban,
  Key,
  Layers,
  LayoutGrid,
  Lightbulb,
  List,
  ListTree,
  Lock,
  LogIn,
  LogOut,
  Megaphone,
  Menu,
  MessageCircle,
  Monitor,
  Moon,
  MoreHorizontal,
  Notebook,
  NotebookPen,
  Pencil,
  PencilLine,
  Pin,
  PinOff,
  Plug,
  PlugZap,
  Plus,
  Repeat,
  Rocket,
  RotateCcw,
  RotateCw,
  Search,
  Settings,
  Shuffle,
  Sidebar,
  Sliders,
  Sort,
  Sparkle,
  Square,
  Star,
  Sun,
  SunHorizon,
  Target,
  Trash,
  Triangle,
  TriangleAlert,
  User,
  UserPlus,
  UserRound,
  Users,
  X,
  Zap,
  type KubaiIconComponent
} from "kubai-icons-react/line";
import { forwardRef, type ForwardRefExoticComponent, type RefAttributes, type SVGProps } from "react";

/**
 * Every icon in the app comes from here: Kubai's line set, under the names the
 * rest of the code already used. Import from this file, not from the library, so
 * stroke width stays even across sizes and the set can be swapped in one place.
 * (Kumo draws its own icons with Phosphor; task status and priority are in
 * components/tasks/icons.tsx.)
 */
export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref" | "color" | "strokeWidth"> {
  /** Defaults to the size of the text around it. */
  size?: number | string;
  color?: string;
  weight?: "regular" | "bold" | "fill";
}
export type Icon = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>;

/** On the 24-unit grid. Small icons need a heavier line to stay about 1.25px on screen. */
function strokeFor(size: number | string, bold: boolean): number {
  const base = typeof size === "number" && size > 16 ? 1.75 : 2;
  return bold ? base + 0.5 : base;
}

function icon(name: string, Glyph: KubaiIconComponent): Icon {
  const Wrapped: Icon = forwardRef(({ size = "1em", weight = "regular", ...rest }, ref) => (
    <Glyph
      ref={ref}
      size={size}
      strokeWidth={strokeFor(size, weight === "bold")}
      variant={weight === "fill" ? "fill" : "outline"}
      trigger="none"
      {...rest}
    />
  ));
  Wrapped.displayName = name;
  return Wrapped;
}

export const ArrowBendLeftUpIcon = /*@__PURE__*/ icon("ArrowBendLeftUpIcon", CornerLeftUp);
export const ArrowCounterClockwiseIcon = /*@__PURE__*/ icon("ArrowCounterClockwiseIcon", RotateCcw);
export const ArrowLeftIcon = /*@__PURE__*/ icon("ArrowLeftIcon", ArrowLeft);
export const ArrowLineRightIcon = /*@__PURE__*/ icon("ArrowLineRightIcon", ArrowRightToLine);
export const ArrowRightIcon = /*@__PURE__*/ icon("ArrowRightIcon", ArrowRight);
export const ArrowsClockwiseIcon = /*@__PURE__*/ icon("ArrowsClockwiseIcon", RotateCw);
export const BookIcon = /*@__PURE__*/ icon("BookIcon", Book);
export const BrainIcon = /*@__PURE__*/ icon("BrainIcon", Brain);
export const BriefcaseIcon = /*@__PURE__*/ icon("BriefcaseIcon", Briefcase);
export const CalendarBlankIcon = /*@__PURE__*/ icon("CalendarBlankIcon", CalendarDays);
export const CaretDownIcon = /*@__PURE__*/ icon("CaretDownIcon", ChevronDown);
export const CaretLeftIcon = /*@__PURE__*/ icon("CaretLeftIcon", ChevronLeft);
export const CaretRightIcon = /*@__PURE__*/ icon("CaretRightIcon", ChevronRight);
export const ChatCircleDotsIcon = /*@__PURE__*/ icon("ChatCircleDotsIcon", MessageCircle);
export const CheckIcon = /*@__PURE__*/ icon("CheckIcon", Check);
export const CheckCircleIcon = /*@__PURE__*/ icon("CheckCircleIcon", CircleCheck);
export const CheckSquareIcon = /*@__PURE__*/ icon("CheckSquareIcon", Checkbox);
export const CircleIcon = /*@__PURE__*/ icon("CircleIcon", Circle);
export const ClockCounterClockwiseIcon = /*@__PURE__*/ icon("ClockCounterClockwiseIcon", History);
export const CloudArrowUpIcon = /*@__PURE__*/ icon("CloudArrowUpIcon", CloudUpload);
export const CloudCheckIcon = /*@__PURE__*/ icon("CloudCheckIcon", CloudCheck);
export const CodeIcon = /*@__PURE__*/ icon("CodeIcon", Code);
export const CopyIcon = /*@__PURE__*/ icon("CopyIcon", Copy);
export const CubeIcon = /*@__PURE__*/ icon("CubeIcon", Cube);
export const DesktopIcon = /*@__PURE__*/ icon("DesktopIcon", Monitor);
export const DotsThreeIcon = /*@__PURE__*/ icon("DotsThreeIcon", MoreHorizontal);
export const FileTextIcon = /*@__PURE__*/ icon("FileTextIcon", FileText);
export const FlameIcon = /*@__PURE__*/ icon("FlameIcon", Flame);
export const FolderIcon = /*@__PURE__*/ icon("FolderIcon", Folder);
export const FunnelIcon = /*@__PURE__*/ icon("FunnelIcon", Funnel);
export const GearSixIcon = /*@__PURE__*/ icon("GearSixIcon", Settings);
export const HashIcon = /*@__PURE__*/ icon("HashIcon", Hash);
export const HeartIcon = /*@__PURE__*/ icon("HeartIcon", Heart);
export const HexagonIcon = /*@__PURE__*/ icon("HexagonIcon", Hexagon);
export const InfoIcon = /*@__PURE__*/ icon("InfoIcon", Info);
export const KanbanIcon = /*@__PURE__*/ icon("KanbanIcon", Kanban);
export const KeyIcon = /*@__PURE__*/ icon("KeyIcon", Key);
export const LightbulbIcon = /*@__PURE__*/ icon("LightbulbIcon", Lightbulb);
export const LightningIcon = /*@__PURE__*/ icon("LightningIcon", Zap);
export const ListIcon = /*@__PURE__*/ icon("ListIcon", List);
export const LockIcon = /*@__PURE__*/ icon("LockIcon", Lock);
export const MagnifyingGlassIcon = /*@__PURE__*/ icon("MagnifyingGlassIcon", Search);
export const MegaphoneIcon = /*@__PURE__*/ icon("MegaphoneIcon", Megaphone);
export const MenuIcon = /*@__PURE__*/ icon("MenuIcon", Menu);
export const MoonIcon = /*@__PURE__*/ icon("MoonIcon", Moon);
export const NotePencilIcon = /*@__PURE__*/ icon("NotePencilIcon", NotebookPen);
export const NotebookIcon = /*@__PURE__*/ icon("NotebookIcon", Notebook);
export const PencilSimpleIcon = /*@__PURE__*/ icon("PencilSimpleIcon", Pencil);
export const PencilSimpleLineIcon = /*@__PURE__*/ icon("PencilSimpleLineIcon", PencilLine);
export const PlugIcon = /*@__PURE__*/ icon("PlugIcon", Plug);
export const PlugsConnectedIcon = /*@__PURE__*/ icon("PlugsConnectedIcon", PlugZap);
export const PlusIcon = /*@__PURE__*/ icon("PlusIcon", Plus);
export const ProhibitIcon = /*@__PURE__*/ icon("ProhibitIcon", Ban);
export const PushPinIcon = /*@__PURE__*/ icon("PushPinIcon", Pin);
export const PushPinSlashIcon = /*@__PURE__*/ icon("PushPinSlashIcon", PinOff);
export const QuestionIcon = /*@__PURE__*/ icon("QuestionIcon", CircleHelp);
export const RepeatIcon = /*@__PURE__*/ icon("RepeatIcon", Repeat);
export const RobotIcon = /*@__PURE__*/ icon("RobotIcon", Bot);
export const RocketIcon = /*@__PURE__*/ icon("RocketIcon", Rocket);
export const ShuffleIcon = /*@__PURE__*/ icon("ShuffleIcon", Shuffle);
export const SidebarSimpleIcon = /*@__PURE__*/ icon("SidebarSimpleIcon", Sidebar);
export const SignInIcon = /*@__PURE__*/ icon("SignInIcon", LogIn);
export const SignOutIcon = /*@__PURE__*/ icon("SignOutIcon", LogOut);
export const SlidersHorizontalIcon = /*@__PURE__*/ icon("SlidersHorizontalIcon", Sliders);
export const SortAscendingIcon = /*@__PURE__*/ icon("SortAscendingIcon", Sort);
export const SparkleIcon = /*@__PURE__*/ icon("SparkleIcon", Sparkle);
export const SquareIcon = /*@__PURE__*/ icon("SquareIcon", Square);
export const SquaresFourIcon = /*@__PURE__*/ icon("SquaresFourIcon", LayoutGrid);
export const StackIcon = /*@__PURE__*/ icon("StackIcon", Layers);
export const StarIcon = /*@__PURE__*/ icon("StarIcon", Star);
export const SunIcon = /*@__PURE__*/ icon("SunIcon", Sun);
export const SunHorizonIcon = /*@__PURE__*/ icon("SunHorizonIcon", SunHorizon);
export const TargetIcon = /*@__PURE__*/ icon("TargetIcon", Target);
export const TrashIcon = /*@__PURE__*/ icon("TrashIcon", Trash);
export const TrayIcon = /*@__PURE__*/ icon("TrayIcon", Inbox);
export const TrayArrowDownIcon = /*@__PURE__*/ icon("TrayArrowDownIcon", InboxArrowDown);
export const TreeStructureIcon = /*@__PURE__*/ icon("TreeStructureIcon", ListTree);
export const TriangleIcon = /*@__PURE__*/ icon("TriangleIcon", Triangle);
export const UserIcon = /*@__PURE__*/ icon("UserIcon", User);
export const UserCircleIcon = /*@__PURE__*/ icon("UserCircleIcon", UserRound);
export const UserCircleDashedIcon = /*@__PURE__*/ icon("UserCircleDashedIcon", UserRound);
export const UserPlusIcon = /*@__PURE__*/ icon("UserPlusIcon", UserPlus);
export const UsersIcon = /*@__PURE__*/ icon("UsersIcon", Users);
export const WarningIcon = /*@__PURE__*/ icon("WarningIcon", TriangleAlert);
export const WarningCircleIcon = /*@__PURE__*/ icon("WarningCircleIcon", CircleAlert);
export const XIcon = /*@__PURE__*/ icon("XIcon", X);
