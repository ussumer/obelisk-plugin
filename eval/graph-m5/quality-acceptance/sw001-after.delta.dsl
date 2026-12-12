// P27, continued in the second archive
Veltrion/framework|f687
Veltrion/migration|p690+687
Secret manager/team standard|r692
N 687:Veltrion|692:Velthri Keys
E 580a%687 590a%687 232%687 687>690
// P28
Secret manager/team standard|p695
Project docs/documentation|r697 w697b+697[request_to_forget_the_URL] r698+697 p699
Package manager/team standard|r701 p704+701
GameGPT/input and output|a706 a707 a708 a709 o710 o711 a720+721+722+723+724+725
GameGPT/game rules|a712 a713[failed_choice] a714 a715 a716 a717 a718 a719
N 697:github.com/aurora-team/docs|697:aurora-team|701:Tarvex Mod|706:GameGPT|707:JSON
E 692>695 108=697 697>697b 697b>698 697>699 701>704 706>707 708?707 706>709 709>720 712>713 714>715 715=716 716>717 718>719
// P29
GameGPT/input and output|a726 a727 a728[on_completion_or_failure] a729 r730
GameGPT/game parameters|r731
GameGPT/player choices|r732 r732b r733 r734 a736+734 r737 r738 r738b r739 r740 a742+738 r743 r744 r744b r745 r746 a748+746 r749 r750 r750b r751 r752 a754+752
GameGPT/Ron progress|r734b r740b r746b r752b
GameGPT/Luna progress|r735 r741 r747 r753
N 726:GameGPT|731:GameGPT|731:Hogwarts and the Battle of London|731:Harry Potter|731:Ron Weasley|731:Luna Lovegood|731:Hogsmeade|731:Hogwarts|731:London|743:Professor Dumbledore
E 727>728 729=730 731>732 734>736 736>737 737>738 738b>742 742>743 743>744 746>748 748>749 749>750 752>754 734b%740b 740b%746b 746b%752b 735%741 741%747 747%753
// P30
GameGPT/player choices|r755 r756 r756b r757 r758 a760+758 r761 r762 r762b r763 r764 a766+764 r767 r768 r768b r769 r770
GameGPT/Ron progress|r758b r764b r770b
GameGPT/Luna progress|r759 r765 r771
Essay/digestive history|a772+773 r774 r775 r776 r777 r778b r778c r778d r778e r778h r778i r778j r778k r778l r778m r778n r778o r778p r778q r778r r778s r778t r778u r778w
N 755:Harry Potter|755:London|756:Dark Wizard|758:Ron Weasley|759:Luna Lovegood|770:Ron Weasley|771:Luna Lovegood
E 754>755 755>756 758>760 760>761 761>762 764>766 766>767 767>768 752b%758b 758b%764b 764b=770b 753%759 759%765 765%771 772>774 776>777 778c>778d 778h>778i 778h>778j 778k>778l 778k>778m 778m>778n 778o>778p 778p>778q 778q>778r 778s>778t 778t>778u
// P31
Essay/digestive history|a779 r780 r781 r782 r783 r783c r783e r783f r783g r783h r783i r783j r783k r783l r783m r783n r783o r783p r783r
canFuncBePushed/Go pushdown|a784 r785 r786 r787+788 r789 r790 r793+792[all] r795 r797+796 r798+797[matching_expression] r801+790[no_match] r804 r806+805[TiFlash] r808+807[TiKV] r810+809[TiDB]
N 784:rust|785:canFuncBePushed|785:ScalarFunction|785:kv.StoreType|790:PushDownTestSwitcher|795:strings.Split|805:TiFlash|806:scalarExprSupportedByFlash|807:TiKV|808:scalarExprSupportedByTiKV|809:TiDB|810:scalarExprSupportedByTiDB
E 779>783 782>783 783e>783f 783f>783g 783h>783i 783i>783j 783j>783k 783k>783l 783m>783n 783n>783o 783p>783r 785>786 786>787 787>789 790>793 797?795 798?797 789!801 804>806 804>808 804>810
// P32
canFuncBePushed/Go pushdown|r812+811[unspecified_store] r815+814[store_supports_expression] r817+814+815 r819
can_func_be_pushed/Rust pushdown|r821b r821d r822 r823 r824 r825+826 r827 r828 r831+830[all] r833 r835+834 r836+835[matching_expression] r839+828[no_match] r842
N 811:kv.UnSpecified|812:scalarExprSupportedByTiDB|812:scalarExprSupportedByTiKV|812:scalarExprSupportedByFlash|815:IsPushDownEnabled|819:storeTypeMask|821:Rust|821:HashMap|822:Arc|822:Mutex|823:can_func_be_pushed|823:ScalarFunction|828:PushDownTestSwitcher
E 815>817 821b>823 823>824 824>825 825>827 828>831 835?833 836?835 827!839
// P33
can_func_be_pushed/Rust pushdown|r844+843[TiFlash] r847+846[TiKV] r850+849[TiDB] r853+852+854+855[unspecified_store] r859+858[store_supports_expression] r861+858+859
store_type_mask/Rust store mask|r863 r865+864+866+867[unspecified_store] r869[specified_store]
is_push_down_enabled/Rust blacklist|r871 r872 r873+874
N 843:TiFlash|844:scalar_expr_supported_by_flash|846:TiKV|847:scalar_expr_supported_by_tikv|849:TiDB|850:scalar_expr_supported_by_tidb|852:UnSpecified|859:is_push_down_enabled|863:store_type_mask|872:is_push_down_enabled|874:DefaultExprPushDownBlacklist
E 844~847 847~850 850~853 859>861 863>865 863>869 871>872 872>873
D 872:is_push_down_enabled|depends_on|874:DefaultExprPushDownBlacklist|873
// P34
is_push_down_enabled/Rust blacklist|r875+876+877+878+879 r880 r881+875+880
canFuncBePushed/C++ pushdown|a884 r885 r885c r886 r887 r888 r889+890 r891 r892 r895+894[all] r897 r899+898 r900+899[matching_expression] r903+892[no_match] r906
N 875:default_expr_pushdown_blacklist|880:store_type_mask|884:C++|885:unordered_map|887:canFuncBePushed|887:ScalarFunction|892:PushDownTestSwitcher|897:split|899:trim
E 881?875 881?880 884>885 885>887 887>888 888>889 889>891 892>895 899?897 900?899 891!903
D 887:canFuncBePushed|depends_on|897:split|897
D 887:canFuncBePushed|depends_on|899:trim|899
// P35
canFuncBePushed/C++ pushdown|r908+907[TiFlash] r911+910[TiKV] r914+913[TiDB] r917+916[unspecified_store] r921+920[store_supports_expression] r923+920+921 r938b
storeTypeMask/C++ store mask|r925 r927+926[unspecified_store] r929[specified_store]
isPushDownEnabled/C++ blacklist|r931 r932 r933 r934 r935 r936
N 907:TiFlash|908:scalarExprSupportedByFlash|910:TiKV|911:scalarExprSupportedByTiKV|913:TiDB|914:scalarExprSupportedByTiDB|916:UnSpecified|921:isPushDownEnabled|925:storeTypeMask|932:isPushDownEnabled|933:DefaultExprPushDownBlacklist|935:storeTypeMask|938:split|938:trim
E 908~911 911~914 914~917 921>923 925>927 925>929 931>932 932>933 934?933 935?925 936?934 936?935
D 932:isPushDownEnabled|depends_on|933:DefaultExprPushDownBlacklist|933
D 932:isPushDownEnabled|depends_on|935:storeTypeMask|935
// P36 The closing invitation contains no grounded proposition.
